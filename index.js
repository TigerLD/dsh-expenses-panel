/**
 * Серверная часть панели «Расходы».
 *
 * Сводит каждый сохранённый журнал сессии в одну строку, разбивая расход
 * токенов по модели и тарифному периоду (пик / непик), и отдаёт готовый JSON
 * по адресу /expenses-panel/data. Браузерная часть журналы сессий не читает.
 *
 * Дополнительно серверная часть получает:
 *   - цены моделей с официальной страницы DeepSeek (api-docs.deepseek.com);
 *   - курс доллара ЦБ РФ (cbr.ru).
 * Обе величины кешируются в памяти и обновляются по TTL или по запросу.
 *
 * В строку сессии попадают:
 *   - события `assistant/message` — запросы к модели, модель и расход токенов;
 *   - события `tool/call` — вызовы инструментов;
 *   - токены — раздельно по модели и периоду (пик / непик), а также за сегодня.
 *
 * Пиковыми считаются интервалы 01:00–04:00 и 06:00–10:00 UTC по будням
 * (понедельник–пятница), как указано на странице цен DeepSeek. Праздники КНР
 * учитываются по официальному графику Госсовета на 2026–2027 годы (даты
 * сравниваются по пекинской дате, UTC+8): в праздничный день весь день
 * действует непиковый тариф.
 */

import {
  CN_HOLIDAYS,
  BASELINE_PRICING,
  BASELINE_RATE,
  TARIFF_HISTORY,
  PRICING_URL,
  RATE_URL,
  READ_CONCURRENCY,
  SESSION_READ_TIMEOUT_MS,
  PRICING_TTL_MS,
  RATE_TTL_MS,
  ERROR_COOLDOWN_MS,
  TITLE_TTL_MS,
  TITLE_MISSING_TTL_MS,
  TITLE_ERROR_TTL_MS,
  FORCED_REFRESH_MIN_INTERVAL_MS,
  FORCED_RATES_MIN_INTERVAL_MS,
  RECENT_SESSION_WINDOW_MS,
  RECENT_SESSION_REFRESH_MS,
  COLLECT_DEADLINE_MS,
} from './constants.js'
import { parsePricingMarkdown, parseCbrXml } from './parsers.js'
import { dayKey, localDayBounds, hostTimeZone } from './date-utils.js'
import { fetchBytes } from './fetch-utils.js'
import {
  historicalTariffKey,
  foldSession,
  blankRow,
  errorText,
  mapLimit,
  checkHolidaysFreshness,
  holidaysExpireSoon,
} from './session-utils.js'

const ROUTE_PATH = '/expenses-panel/data'
const SESSION_READ_ERROR_MESSAGE = 'не удалось прочитать журнал сессии'
const INTERNAL_ERROR_MESSAGE = 'внутренняя ошибка сервера'

/** Ошибка таймаута с собственным типом: текст сообщения не используется для классификации. */
export class TimeoutError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TimeoutError'
  }
}

function withTimeout(operation, ms, label) {
  const controller = new AbortController()
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new TimeoutError((label || 'операция') + ': превышено время ожидания'))
    }, ms)
  })
  let pending
  try {
    pending = typeof operation === 'function' ? operation(controller.signal) : operation
  } catch (error) {
    clearTimeout(timer)
    return Promise.reject(error)
  }
  return Promise.race([Promise.resolve(pending), timeout]).finally(() => clearTimeout(timer))
}

/** Только чтение журналов; транспорт — веб-сервер Harness. */
export const inject = ['sessionQuery', 'webServer']

export function apply(ctx) {
  checkHolidaysFreshness(ctx.logger)
  /** id -> { row, live }: законченный журнал читается один раз. */
  const cache = new Map()
  /** id, для которых новый запрос не уложился в бюджет: кеш не затёрт, нужно перечитать. */
  const staleSessionIds = new Set()
  /** id -> { current, previous }: последнее чтение и вытесненное после таймаута. */
  const pendingSessionReads = new Map()
  let cacheDay = null
  let cacheRule = null
  /** Одна общая выборка для одновременных запросов. */
  let shared = null
  let forcedShared = null
  let lastForcedAt = 0
  let lastForcedRatesAt = 0
  let lastResult = null
  /** Модели последнего успешно разобранного тарифа — источник для неполных колонок. */
  let lastLivePricingModels = null

  let pricingState = {
    data: BASELINE_PRICING,
    fetchedAt: 0,
    live: false,
    error: null,
    retryAt: 0,
  }
  let rateState = {
    data: BASELINE_RATE,
    fetchedAt: 0,
    live: false,
    error: null,
    retryAt: 0,
  }
  let pricingPromise = null
  let ratePromise = null
  let backgroundRates = null

  function pricingFresh() {
    return pricingState.fetchedAt > 0 && Date.now() - pricingState.fetchedAt < PRICING_TTL_MS
  }

  function rateFresh() {
    return rateState.fetchedAt > 0 && Date.now() - rateState.fetchedAt < RATE_TTL_MS
  }

  function pricingDataFromParse(parsed) {
    const liveModels = {}
    const models = {}
    for (const name of Object.keys(parsed.models)) {
      liveModels[name] = cloneModelPricing(parsed.models[name])
      models[name] = cloneModelPricing(parsed.models[name])
    }
    const priceSources = {}
    for (const name of parsed.skippedModels || []) {
      const previous = lastLivePricingModels && lastLivePricingModels[name]
      const fallback = previous || BASELINE_PRICING.models[name]
      if (!fallback) continue
      const source = previous ? 'lastKnown' : 'baseline'
      models[name] = cloneModelPricing(fallback)
      models[name].priceSource = source
      priceSources[name] = source
    }
    lastLivePricingModels = Object.assign({}, lastLivePricingModels, liveModels)
    return {
      ...parsed,
      source: PRICING_URL,
      models,
      partial: parsed.partial === true,
      skippedModels: Array.isArray(parsed.skippedModels) ? parsed.skippedModels.slice() : [],
      priceSources,
    }
  }

  function loadPricing(force) {
    if (!force && Date.now() < pricingState.retryAt) return Promise.resolve(pricingState)
    if (!force && pricingFresh()) return Promise.resolve(pricingState)
    if (pricingPromise) return pricingPromise
    const run = (async () => {
      try {
        const bytes = await fetchBytes(PRICING_URL)
        const parsed = parsePricingMarkdown(bytes.toString('utf8'))
        const data = pricingDataFromParse(parsed)
        if (data.partial) {
          ctx.logger?.warn?.(
            'expenses-panel: неполные колонки тарифов пропущены: %s',
            data.skippedModels.join(', '),
          )
        }
        pricingState = {
          data,
          fetchedAt: Date.now(),
          live: true,
          error: null,
          retryAt: 0,
        }
      } catch (error) {
        const message = errorText(error)
        pricingState = {
          data: pricingState.data,
          fetchedAt: pricingState.fetchedAt,
          live: pricingState.live,
          error: message,
          retryAt: Date.now() + ERROR_COOLDOWN_MS,
        }
        ctx.logger?.warn?.('expenses-panel: не удалось получить тарифы DeepSeek: %s', message)
      }
      return pricingState
    })()
    pricingPromise = run
    run
      .finally(() => {
        if (pricingPromise === run) pricingPromise = null
      })
      .catch(() => {})
    return run
  }

  function loadRate(force) {
    if (!force && Date.now() < rateState.retryAt) return Promise.resolve(rateState)
    if (!force && rateFresh()) return Promise.resolve(rateState)
    if (ratePromise) return ratePromise
    const run = (async () => {
      try {
        const bytes = await fetchBytes(RATE_URL)
        const parsed = parseCbrXml(bytes.toString('latin1'))
        rateState = {
          data: parsed,
          fetchedAt: Date.now(),
          live: true,
          error: null,
          retryAt: 0,
        }
      } catch (error) {
        const message = errorText(error)
        rateState = {
          data: rateState.data,
          fetchedAt: rateState.fetchedAt,
          live: rateState.live,
          error: message,
          retryAt: Date.now() + ERROR_COOLDOWN_MS,
        }
        ctx.logger?.warn?.('expenses-panel: не удалось получить курс ЦБ: %s', message)
      }
      return rateState
    })()
    ratePromise = run
    run
      .finally(() => {
        if (ratePromise === run) ratePromise = null
      })
      .catch(() => {})
    return run
  }

  async function ensureRates(force) {
    await Promise.all([loadPricing(force), loadRate(force)])
  }

  function startBackgroundRates() {
    if (backgroundRates) return
    const run = ensureRates(false)
      .catch(() => {})
      .finally(() => {
        if (backgroundRates === run) backgroundRates = null
      })
    backgroundRates = run
  }

  function ratesNeedRefresh() {
    const now = Date.now()
    return (
      (!pricingFresh() && now >= pricingState.retryAt) ||
      (!rateFresh() && now >= rateState.retryAt)
    )
  }

  function cloneModelPricing(entry) {
    return {
      ...entry,
      cacheHit: entry.cacheHit ? { ...entry.cacheHit } : entry.cacheHit,
      cacheMiss: entry.cacheMiss ? { ...entry.cacheMiss } : entry.cacheMiss,
      output: entry.output ? { ...entry.output } : entry.output,
    }
  }

 function pricingPayload(state = pricingState) {
   const data = state.data
   const models = {}
   for (const name of Object.keys(data.models)) {
     models[name] = cloneModelPricing(data.models[name])
   }
   for (const entry of TARIFF_HISTORY) {
     for (const name of Object.keys(entry.models)) {
        const key = historicalTariffKey(name, entry.effectiveFromUtc)
        models[key] = cloneModelPricing(entry.models[name])
        if (entry.assumption) {
          models[key].assumption = true
        }
     }
   }
   return {
      source: data.source,
      fetchedAt: state.fetchedAt || null,
      live: state.live,
      error: state.error,
      models,
      partial: data.partial === true,
      skippedModels: Array.isArray(data.skippedModels) ? data.skippedModels.slice() : [],
      priceSources:
        data.priceSources && typeof data.priceSources === 'object' ? { ...data.priceSources } : {},
      peakWindowsUtc: data.peakWindowsUtc,
      peakWeekdays: data.peakWeekdays,
      peakWindowsConfirmed: data.peakWindowsConfirmed,
      peakWeekdaysConfirmed: data.peakWeekdaysConfirmed,
      peakHolidaysConfirmed: data.peakHolidaysConfirmed,
      peakHolidaysApplied: CN_HOLIDAYS.size > 0,
    }
  }

  function ratePayload(state = rateState) {
    return {
      usdRub: state.data.usdRub,
      date: state.data.date,
      source: state.data.source,
      fetchedAt: state.fetchedAt || null,
      live: state.live,
      error: state.error,
    }
  }

  async function readTitles(sessionIds) {
    const titles = new Map()
    if (!sessionIds.length) return { titles, failed: false }
    if (typeof ctx.sessionQuery.readTitleSnapshots !== 'function') return { titles, failed: true }
    let failed = false
    try {
      const results = await withTimeout(
        (signal) => ctx.sessionQuery.readTitleSnapshots(sessionIds, signal),
        SESSION_READ_TIMEOUT_MS,
        'readTitleSnapshots',
      )
      if (!Array.isArray(results)) return { titles, failed: true }
      for (const item of results) {
        if (!item || item.status !== 'fulfilled') {
          failed = true
          continue
        }
        const observation = item.value
        if (observation && observation.title && typeof observation.title.title === 'string') {
          titles.set(item.sessionId, observation.title.title)
        }
      }
    } catch (error) {
      failed = true
      ctx.logger?.warn?.('expenses-panel: не удалось прочитать заголовки сессий: %s', errorText(error))
    }
    return { titles, failed }
  }

  function readSessionLimited(
    id,
    force = false,
    timeoutMs = SESSION_READ_TIMEOUT_MS,
    markTimedOut = true,
  ) {
    const timeoutError = () => new TimeoutError('readSession: превышено время ожидания')
    const wait = (state) => withTimeout(() => state.pending, timeoutMs, 'readSession').catch((error) => {
      if (error instanceof TimeoutError) {
        if (markTimedOut) state.timedOut = true
        else error.deadlineLimited = true
      }
      throw error
    })

    let slot = pendingSessionReads.get(id)
    if (slot && slot.current && !slot.current.timedOut) return wait(slot.current)
    if (slot && slot.current && slot.current.timedOut) {
      if (!force || slot.previous) return Promise.reject(timeoutError())
      slot.previous = slot.current
      slot.current = null
    }
    if (!slot) {
      slot = { current: null, previous: null }
      pendingSessionReads.set(id, slot)
    }

    const pending = Promise.resolve().then(() => ctx.sessionQuery.readSession(id))
    const state = { pending, timedOut: false }
    const settle = () => {
      const currentSlot = pendingSessionReads.get(id)
      if (!currentSlot) return
      if (currentSlot.current === state) currentSlot.current = null
      if (currentSlot.previous === state) currentSlot.previous = null
      if (!currentSlot.current && !currentSlot.previous) pendingSessionReads.delete(id)
    }
    pending.then(settle, settle)
    slot.current = state
    return wait(state)
  }

  async function collect(force) {
    const deadlineAt = Date.now() + COLLECT_DEADLINE_MS
    const raw = await withTimeout(
      (signal) => ctx.sessionQuery.listSessions(signal),
      SESSION_READ_TIMEOUT_MS,
      'listSessions',
    )
    if (!Array.isArray(raw)) {
      throw new Error('некорректный ответ хранилища списка сессий')
    }
    const records = []
    let invalidRecords = 0
    for (const record of raw) {
      const header = record && record.header
      if (!header || typeof header.id !== 'string' || !header.id) {
        invalidRecords += 1
        continue
      }
      records.push(record)
    }
    if (invalidRecords > 0) {
      ctx.logger?.warn?.(
        'expenses-panel: пропущено некорректных записей listSessions: %d',
        invalidRecords,
      )
    }

    const now = Date.now()
    const todayKey = dayKey(now)
    const bounds = localDayBounds(now)
    const pricingSnapshot = pricingState
    const rateSnapshot = rateState
    const pricing = pricingSnapshot.data
    const ruleSignature = JSON.stringify([pricing.peakWindowsUtc, pricing.peakWeekdays])
    if (cacheDay !== todayKey || cacheRule !== ruleSignature) {
      cache.clear()
      staleSessionIds.clear()
      cacheDay = todayKey
      cacheRule = ruleSignature
    }
    const context = {
      todayStart: bounds.start,
      todayEnd: bounds.end,
      pricing,
    }

    const ids = records.map((record) => record.header.id)
    const seen = new Set(ids)
    const titleIds = []
    for (const record of records) {
      const id = record.header.id
      const cached = cache.get(id)
      const errorFresh =
        cached && cached.titleErrorAt && now - cached.titleErrorAt < TITLE_ERROR_TTL_MS
      if (!force && errorFresh) continue
      const titleTtl = cached && cached.title ? TITLE_TTL_MS : TITLE_MISSING_TTL_MS
      if (force || !cached || now - (cached.titleAt || 0) >= titleTtl) titleIds.push(id)
    }
    const { titles: fetchedTitles, failed: titleFetchFailed } = await readTitles(titleIds)
    const requestedTitleIds = new Set(titleIds)
    for (const record of records) {
      const id = record.header.id
      const cached = cache.get(id)
      if (!cached || !requestedTitleIds.has(id)) continue
      if (fetchedTitles.has(id)) {
        cached.title = fetchedTitles.get(id)
        cached.titleAt = now
        cached.titleErrorAt = 0
      } else if (titleFetchFailed) {
        cached.titleErrorAt = now
      } else {
        cached.title = null
        cached.titleAt = now
        cached.titleErrorAt = 0
      }
    }
    const titles = new Map()
    for (const record of records) {
      const id = record.header.id
      const cached = cache.get(id)
      const fetched = fetchedTitles.get(id)
      if (fetched != null) titles.set(id, fetched)
      else if (cached && cached.title) titles.set(id, cached.title)
    }

    let deadlineExceeded = false
    const sessions = await mapLimit(records, READ_CONCURRENCY, async (record) => {
      const header = record.header
      const id = header.id
      const title = titles.get(id) || null
      const live = record.live === true
      const cached = cache.get(id)
      const cacheFailedRead = () => {
        staleSessionIds.delete(id)
        const row = blankRow(header, SESSION_READ_ERROR_MESSAGE)
        cache.set(id, {
          row,
          live,
          title,
          titleAt: cached ? cached.titleAt : now,
          titleErrorAt: cached ? cached.titleErrorAt : titleFetchFailed ? now : 0,
          checkedAt: now,
        })
        return Object.assign({}, row, { title })
      }
      const staleRow = () => {
        if (!cached || !cached.row || cached.row.error) return null
        staleSessionIds.add(id)
        return Object.assign({}, cached.row, {
          title: titles.get(id) || cached.title || null,
          stale: true,
        })
      }

      if (!force && cached && !cached.row.error && !live && !cached.live && !staleSessionIds.has(id)) {
        // SessionRecord не содержит updatedAt/mtime/size/числа событий,
        // поэтому недавнюю законченную сессию перечитываем раз в 5 минут.
        const lastActive =
          typeof cached.row.lastActiveAt === 'number' && Number.isFinite(cached.row.lastActiveAt)
            ? cached.row.lastActiveAt
            : cached.row.createdAt
        const recentlyActive =
          typeof lastActive === 'number' &&
          Number.isFinite(lastActive) &&
          now - lastActive <= RECENT_SESSION_WINDOW_MS
        const checkedFresh = now - (cached.checkedAt || 0) < RECENT_SESSION_REFRESH_MS
        if (!recentlyActive || checkedFresh) {
          return Object.assign({}, cached.row, { title: titles.get(id) || cached.title || null })
        }
      }

      const remaining = deadlineAt - Date.now()
      if (remaining <= 0) {
        deadlineExceeded = true
        const stale = staleRow()
        if (stale) return stale
        return cacheFailedRead()
      }
      try {
        // Таймаут из-за общего бюджета сбора не означает, что чтение зависло:
        // не помечаем его timedOut, чтобы следующий запрос мог дождаться результата.
        const limitedByDeadline = remaining < SESSION_READ_TIMEOUT_MS
        const snapshot = await readSessionLimited(
          id,
          force,
          Math.min(SESSION_READ_TIMEOUT_MS, remaining),
          !limitedByDeadline,
        )
        if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.events)) {
          ctx.logger?.warn?.('expenses-panel: некорректный ответ readSession для %s', id)
          return cacheFailedRead()
        }
        const session = snapshot.session && typeof snapshot.session === 'object' ? snapshot.session : header
        const inherited =
          Number.isSafeInteger(snapshot.inheritedEventCount) && snapshot.inheritedEventCount > 0
            ? snapshot.inheritedEventCount
            : 0
        const row = foldSession(session, snapshot.events.slice(inherited), context)
        const title = titles.get(id) || null
        staleSessionIds.delete(id)
        cache.set(id, {
          row,
          live,
          title,
          titleAt: cached ? cached.titleAt : now,
          titleErrorAt: cached ? cached.titleErrorAt : titleFetchFailed ? now : 0,
          checkedAt: now,
        })
        return Object.assign({}, row, { title })
      } catch (error) {
        const deadlineTimeout = error instanceof TimeoutError && error.deadlineLimited === true
        if (deadlineTimeout || Date.now() >= deadlineAt) deadlineExceeded = true
        const message = errorText(error)
        ctx.logger?.warn?.('expenses-panel: не удалось прочитать сессию %s: %s', id, message)
        if (deadlineTimeout) {
          const stale = staleRow()
          if (stale) return stale
        }
        return cacheFailedRead()
      }
    })

    for (const id of cache.keys()) {
      if (!seen.has(id)) {
        cache.delete(id)
        staleSessionIds.delete(id)
      }
    }
    for (const id of staleSessionIds) {
      if (!seen.has(id)) staleSessionIds.delete(id)
    }

    return {
      generatedAt: now,
      today: todayKey,
      timezone: hostTimeZone(),
      invalidRecords,
      partial: deadlineExceeded || invalidRecords > 0 || sessions.some((row) => row && row.error),
      deadlineExceeded,
      skippedUsage: sessions.reduce(
        (total, row) => total + (row && typeof row.skippedUsage === 'number' ? row.skippedUsage : 0),
        0,
      ),
      sessions,
      pricing: pricingPayload(pricingSnapshot),
      rate: ratePayload(rateSnapshot),
      holidaysExpireSoon: holidaysExpireSoon(),
    }
  }

  function requestCollection(force, bypassThrottle = false) {
    if (force) {
      if (forcedShared) return forcedShared
      if (!bypassThrottle && Date.now() - lastForcedAt < FORCED_REFRESH_MIN_INTERVAL_MS && lastResult) {
        return Promise.resolve(lastResult)
      }
      lastForcedAt = Date.now()
      // Не запускаем принудительную сборку параллельно с обычной: она
      // дождётся текущего collect, иначе более ранний результат мог бы
      // перезаписать более свежий lastResult и записи кеша.
      const previous = shared || Promise.resolve()
      const run = previous
        .catch(() => {})
        .then(() => collect(true))
        .then((payload) => {
          lastResult = payload
          return payload
        })
        .finally(() => {
          if (forcedShared === run) forcedShared = null
        })
      forcedShared = run
      return run
    }
    if (forcedShared) return forcedShared
    if (shared) return shared
    const run = collect(false)
      .then((payload) => {
        lastResult = payload
        return payload
      })
      .finally(() => {
        if (shared === run) shared = null
      })
    shared = run
    return run
  }

  const disposeRoute = ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    auth: 'required',
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const body = '{"error":"метод не поддерживается"}'
        res.writeHead(405, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          allow: 'GET, HEAD',
        })
        res.end(body)
        return
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end()
        return
      }
      let refresh = false
      let refreshRates = false
      try {
        const url = new URL(req.url || ROUTE_PATH, 'http://localhost')
        refresh = url.searchParams.get('refresh') === '1'
        refreshRates = url.searchParams.get('rates') === '1'
      } catch (error) {
        refresh = false
        refreshRates = false
      }
      let ratesRefreshing = false
      let ratesThrottled = false
      let forcedRatesThisRequest = false
      let backgroundRatesWasRunning = false
      try {
        const now = Date.now()
        const canForceRates = refreshRates && now - lastForcedRatesAt >= FORCED_RATES_MIN_INTERVAL_MS
        if (canForceRates) {
          lastForcedRatesAt = now
          forcedRatesThisRequest = true
          await ensureRates(true)
        } else if (refreshRates) {
          ratesThrottled = true
        } else if (ratesNeedRefresh()) {
          // Первый и последующие запросы не ждут сеть: отдаём встроенные или
          // последние значения, а тарифы/курс обновляем в фоне.
          ratesRefreshing = true
          backgroundRatesWasRunning = backgroundRates !== null
          if (!backgroundRatesWasRunning) startBackgroundRates()
        }
        const refreshNow = Date.now()
        const refreshThrottled =
          refresh &&
          !forcedShared &&
          !forcedRatesThisRequest &&
          refreshNow - lastForcedAt < FORCED_REFRESH_MIN_INTERVAL_MS &&
          lastResult !== null
        const reuseWhileRatesPending =
          ratesRefreshing &&
          backgroundRatesWasRunning &&
          !refresh &&
          !forcedRatesThisRequest &&
          !shared &&
          !forcedShared &&
          lastResult !== null
        const payload = reuseWhileRatesPending
          ? lastResult
          : await requestCollection(refresh, forcedRatesThisRequest)
        const retryCandidates = []
        if (refreshThrottled) {
          retryCandidates.push(FORCED_REFRESH_MIN_INTERVAL_MS - (refreshNow - lastForcedAt))
        }
        if (ratesThrottled) {
          retryCandidates.push(FORCED_RATES_MIN_INTERVAL_MS - (now - lastForcedRatesAt))
        }
        const throttled = refreshThrottled || ratesThrottled
        const retryAfterSeconds = throttled
          ? Math.max(1, Math.ceil(Math.max(...retryCandidates) / 1000))
          : 0
        const responsePayload = Object.assign({}, payload, {
          ratesRefreshing,
          throttled,
          retryAfterSeconds,
        })
        const body = JSON.stringify(responsePayload)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-store',
        })
        res.end(body)
      } catch (error) {
        ctx.logger?.warn?.('expenses-panel: не удалось собрать отчёт: %s', errorText(error))
        const body = JSON.stringify({ error: INTERNAL_ERROR_MESSAGE })
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-store',
        })
        res.end(body)
      }
    },
  })

  ctx.effect(() => disposeRoute)
}
