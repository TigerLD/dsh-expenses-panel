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
  PEAK_PRICING_START_UTC,
  CURRENT_TARIFF_START_UTC,
  DEFAULT_PEAK_WINDOWS,
  DEFAULT_PEAK_WEEKDAYS,
  CN_HOLIDAYS,
  BEFORE_PEAK_GROUP,
  DEEPSEEK_DIRECT_PROVIDERS,
  UNKNOWN_PROVIDER,
  MODEL_KEY_SEP,
  BASELINE_PRICING,
  BASELINE_RATE,
  TARIFF_HISTORY,
  PRICING_URL,
  RATE_URL,
} from './constants.js'
import { parsePricingMarkdown, parseCbrXml } from './parsers.js'
import { dayKey, localDayBounds, hostTimeZone, beijingDayKey } from './date-utils.js'
import { readLimitedBody, fetchBytes } from './fetch-utils.js'
import {
  pad,
  folderName,
  emptyTokens,
  emptyTotals,
  addTokens,
  hasTokens,
  addModelUsage,
  isPeakTime,
  eventModel,
  isDirectDeepSeekProvider,
  modelKey,
  modelDisplayName,
  tariffHistoryFor,
  historicalModelMatch,
  historicalTariffKey,
  baseRow,
  foldSession,
  blankRow,
  errorText,
  mapLimit,
  measureUsage,
} from './session-utils.js'
import { checkHolidaysFreshness } from './session-utils.js'

const ROUTE_PATH = '/expenses-panel/data'
const READ_CONCURRENCY = 4
const PRICING_TTL_MS = 6 * 60 * 60 * 1000
const RATE_TTL_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 6000
const MAX_FETCH_BYTES = 2 * 1024 * 1024
const ERROR_COOLDOWN_MS = 5 * 60 * 1000
const TITLE_TTL_MS = 30 * 60 * 1000
const TITLE_MISSING_TTL_MS = 5 * 60 * 1000
const FORCED_REFRESH_MIN_INTERVAL_MS = 10 * 1000
const FORCED_RATES_MIN_INTERVAL_MS = 30 * 1000
const RECENT_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000
const RECENT_SESSION_REFRESH_MS = 5 * 60 * 1000

/** Только чтение журналов; транспорт — веб-сервер Harness. */
export const inject = ['sessionQuery', 'webServer']

export function apply(ctx) {
  checkHolidaysFreshness(ctx.logger)
  /** id -> { row, live }: законченный журнал читается один раз. */
  const cache = new Map()
  let cacheDay = null
  let cacheRule = null
  /** Одна общая выборка для одновременных запросов. */
  let shared = null
  let forcedShared = null
  let lastForcedAt = 0
  let lastForcedRatesAt = 0
  let lastResult = null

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

  function pricingFresh() {
    return pricingState.fetchedAt > 0 && Date.now() - pricingState.fetchedAt < PRICING_TTL_MS
  }

  function rateFresh() {
    return rateState.fetchedAt > 0 && Date.now() - rateState.fetchedAt < RATE_TTL_MS
  }

  function loadPricing(force) {
    if (!force && Date.now() < pricingState.retryAt) return Promise.resolve(pricingState)
    if (!force && pricingFresh()) return Promise.resolve(pricingState)
    if (pricingPromise) return pricingPromise
    const run = (async () => {
      try {
        const bytes = await fetchBytes(PRICING_URL)
        const parsed = parsePricingMarkdown(bytes.toString('utf8'))
        pricingState = {
          data: Object.assign({}, parsed, { source: PRICING_URL }),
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

  function ratesNeedRefresh() {
    const now = Date.now()
    return (
      (!pricingFresh() && now >= pricingState.retryAt) ||
      (!rateFresh() && now >= rateState.retryAt)
    )
  }

 function pricingPayload() {
   const models = Object.assign({}, pricingState.data.models)
   for (const entry of TARIFF_HISTORY) {
     for (const name of Object.keys(entry.models)) {
        const key = historicalTariffKey(name, entry.effectiveFromUtc)
        models[key] = { ...entry.models[name] }
        if (entry.assumption) {
          models[key].assumption = true
        }
     }
   }
   return {
      source: pricingState.data.source,
      fetchedAt: pricingState.fetchedAt || null,
      live: pricingState.live,
      error: pricingState.error,
      models,
      peakWindowsUtc: pricingState.data.peakWindowsUtc,
      peakWeekdays: pricingState.data.peakWeekdays,
      peakHolidaysApplied: CN_HOLIDAYS.size > 0,
    }
  }

  function ratePayload() {
    return {
      usdRub: rateState.data.usdRub,
      date: rateState.data.date,
      source: rateState.data.source,
      fetchedAt: rateState.fetchedAt || null,
      live: rateState.live,
      error: rateState.error,
    }
  }

  async function readTitles(sessionIds) {
    const titles = new Map()
    if (!sessionIds.length) return titles
    if (typeof ctx.sessionQuery.readTitleSnapshots !== 'function') return titles
    try {
      const results = await ctx.sessionQuery.readTitleSnapshots(sessionIds)
      if (!Array.isArray(results)) return titles
      for (const item of results) {
        if (!item || item.status !== 'fulfilled') continue
        const observation = item.value
        if (observation && observation.title && typeof observation.title.title === 'string') {
          titles.set(item.sessionId, observation.title.title)
        }
      }
    } catch (error) {
      ctx.logger?.warn?.('expenses-panel: не удалось прочитать заголовки сессий: %s', errorText(error))
    }
    return titles
  }

  async function collect(force) {
    const raw = await ctx.sessionQuery.listSessions()
    const records = []
    if (Array.isArray(raw)) {
      for (const record of raw) {
        const header = record && record.header
        if (header && typeof header.id === 'string' && header.id) records.push(record)
      }
    }

    const now = Date.now()
    const todayKey = dayKey(now)
    const bounds = localDayBounds(now)
    const pricing = pricingState.data
    const ruleSignature = JSON.stringify([pricing.peakWindowsUtc, pricing.peakWeekdays])
    if (cacheDay !== todayKey || cacheRule !== ruleSignature) {
      cache.clear()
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
      const live = record.live === true
      const titleTtl = cached && cached.title ? TITLE_TTL_MS : TITLE_MISSING_TTL_MS
      if (force || live || !cached || now - (cached.titleAt || 0) >= titleTtl) titleIds.push(id)
    }
    const fetchedTitles = await readTitles(titleIds)
    for (const record of records) {
      const id = record.header.id
      const cached = cache.get(id)
      if (!cached || !fetchedTitles.has(id)) continue
      cached.title = fetchedTitles.get(id)
      cached.titleAt = now
    }
    const titles = new Map()
    for (const record of records) {
      const id = record.header.id
      const cached = cache.get(id)
      const fetched = fetchedTitles.get(id)
      if (fetched != null) titles.set(id, fetched)
      else if (cached && cached.title) titles.set(id, cached.title)
    }

    const sessions = await mapLimit(records, READ_CONCURRENCY, async (record) => {
      const header = record.header
      const id = header.id
      const title = titles.get(id) || null
      const live = record.live === true
      const cached = cache.get(id)

      if (!force && cached && !live && !cached.live) {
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

      try {
        const snapshot = await ctx.sessionQuery.readSession(id)
        const session = snapshot && snapshot.session ? snapshot.session : header
        const row = foldSession(session, snapshot ? snapshot.events : null, context)
        const title = titles.get(id) || null
        cache.set(id, { row, live, title, titleAt: now, checkedAt: now })
        return Object.assign({}, row, { title })
      } catch (error) {
        const message = errorText(error)
        ctx.logger?.warn?.('expenses-panel: не удалось прочитать сессию %s: %s', id, message)
        return Object.assign(blankRow(header, message), { title })
      }
    })

    for (const id of cache.keys()) {
      if (!seen.has(id)) cache.delete(id)
    }

    return {
      generatedAt: now,
      today: todayKey,
      timezone: hostTimeZone(),
      skippedUsage: sessions.reduce(
        (total, row) => total + (row && typeof row.skippedUsage === 'number' ? row.skippedUsage : 0),
        0,
      ),
      sessions,
      pricing: pricingPayload(),
      rate: ratePayload(),
    }
  }

  function requestCollection(force) {
    if (force) {
      if (forcedShared) return forcedShared
      if (Date.now() - lastForcedAt < FORCED_REFRESH_MIN_INTERVAL_MS && lastResult) {
        return Promise.resolve(lastResult)
      }
      lastForcedAt = Date.now()
      const run = collect(true)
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
    if (shared) return shared
    if (forcedShared) return forcedShared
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
      try {
        const now = Date.now()
        const canForceRates = refreshRates && now - lastForcedRatesAt >= FORCED_RATES_MIN_INTERVAL_MS
        if (canForceRates) {
          lastForcedRatesAt = now
          await ensureRates(true)
        } else if (ratesNeedRefresh()) {
          // Первый и последующие запросы не ждут сеть: отдаём встроенные или
          // последние значения, а тарифы/курс обновляем в фоне.
          ratesRefreshing = true
          void ensureRates(false).catch(() => {})
        }
        const payload = await requestCollection(refresh)
        const responsePayload = Object.assign({}, payload, { ratesRefreshing })
        const body = JSON.stringify(responsePayload)
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-store',
        })
        res.end(body)
      } catch (error) {
        const body = JSON.stringify({ error: errorText(error) })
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

export { parsePricingMarkdown, parseCbrXml }
