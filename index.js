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
 * не учитываются.
 */

const ROUTE_PATH = '/expenses-panel/data'
const READ_CONCURRENCY = 4
const PRICING_URL = 'https://api-docs.deepseek.com/quick_start/pricing.md'
const RATE_URL = 'https://www.cbr.ru/scripts/XML_daily.asp'
const PRICING_TTL_MS = 6 * 60 * 60 * 1000
const RATE_TTL_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 6000
const MAX_FETCH_BYTES = 2 * 1024 * 1024
const ERROR_COOLDOWN_MS = 5 * 60 * 1000
const TITLE_TTL_MS = 30 * 60 * 1000
const TITLE_MISSING_TTL_MS = 5 * 60 * 1000
const MODEL_KEY_SEP = '::'
const FORCED_REFRESH_MIN_INTERVAL_MS = 10 * 1000
const FORCED_RATES_MIN_INTERVAL_MS = 30 * 1000
const RECENT_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000
const RECENT_SESSION_REFRESH_MS = 5 * 60 * 1000

/** Пиковые интервалы в минутах UTC: 01:00–04:00 и 06:00–10:00. */
const DEFAULT_PEAK_WINDOWS = [[60, 240], [360, 600]]
/** Дни недели (0 — воскресенье) с пиковыми ценами: понедельник–пятница. */
const DEFAULT_PEAK_WEEKDAYS = [1, 2, 3, 4, 5]
/**
 * Праздничные дни КНР по официальным графикам Госсовета на 2026–2027 годы:
 * https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
 * https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
 * Даты сравниваются по пекинской дате (UTC+8): в праздничный день весь день
 * действует непиковый тариф. Для следующих лет список нужно дополнить.
 */
const CN_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03', '2026-02-15', '2026-02-16', '2026-02-17',
  '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06', '2026-05-01', '2026-05-02', '2026-05-03',
  '2026-05-04', '2026-05-05', '2026-06-19', '2026-06-20', '2026-06-21', '2026-09-25',
  '2026-09-26', '2026-09-27', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07', '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10',
  '2027-02-11', '2027-02-12', '2027-02-13', '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', '2027-06-09',
  '2027-09-15', '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05',
  '2027-10-06', '2027-10-07',
])
/**
 * Текущая схема пик/непик действует с 16:00 UTC 16.08.2026
 * (https://api-docs.deepseek.com/news/news260813.md). События раньше не
 * тарифицируются: исторические цены не выдумываем.
 */
const PEAK_PRICING_START_UTC = Date.UTC(2026, 7, 16, 16, 0, 0)
/**
 * После этой даты действует живая таблица со страницы цен
 * (https://api-docs.deepseek.com/news/news260910.md).
 */
const CURRENT_TARIFF_START_UTC = Date.UTC(2026, 8, 10, 4, 0, 0)
/**
 * Расширяемая история тарифов: [{ effectiveFromUtc, models }].
 * Значения за 16.08–10.09.2026 — допущение: взяты из старой версии страницы
 * цен и новостей DeepSeek; официальный архив страницы на момент проверки
 * был недоступен. После 10.09.2026 04:00 UTC действует живая таблица.
 */
const TARIFF_HISTORY = [
  {
    effectiveFromUtc: PEAK_PRICING_START_UTC,
    models: {
      'deepseek-v4-flash': {
        cacheHit: { peak: 0.014, offPeak: 0.007 },
        cacheMiss: { peak: 0.44, offPeak: 0.22 },
        output: { peak: 1.32, offPeak: 0.66 },
      },
      'deepseek-v4-pro': {
        cacheHit: { peak: 0.044, offPeak: 0.022 },
        cacheMiss: { peak: 1.32, offPeak: 0.66 },
        output: { peak: 3.96, offPeak: 1.98 },
      },
    },
  },
]
const BEFORE_PEAK_GROUP = 'before-peak-pricing'
/**
 * Официальные провайдеры DeepSeek: только их запросы тарифицируются по
 * странице DeepSeek. Это id маршрутов `dsh-llm-deepseek-account` и
 * `dsh-llm-deepseek-api-key`.
 */
const DEEPSEEK_DIRECT_PROVIDERS = new Set(['deepseek-account', 'deepseek-official'])
const UNKNOWN_PROVIDER = 'unknown-provider'

/** Базовые цены на случай, если официальную страницу получить не удалось. */
const BASELINE_PRICING = {
  source: PRICING_URL,
  models: {
    'deepseek-flash': {
      cacheHit: { peak: 0.006, offPeak: 0.003 },
      cacheMiss: { peak: 0.3, offPeak: 0.15 },
      output: { peak: 1.2, offPeak: 0.6 },
    },
    'deepseek-v4-pro': {
      cacheHit: { peak: 0.044, offPeak: 0.022 },
      cacheMiss: { peak: 1.32, offPeak: 0.66 },
      output: { peak: 3.96, offPeak: 1.98 },
    },
  },
  peakWindowsUtc: DEFAULT_PEAK_WINDOWS,
  peakWeekdays: DEFAULT_PEAK_WEEKDAYS,
}

/** Базовый курс доллара ЦБ на случай недоступности cbr.ru. */
const BASELINE_RATE = {
  usdRub: 83.3603,
  date: '',
  source: RATE_URL,
}

/** Только чтение журналов; транспорт — веб-сервер Harness. */
export const inject = ['sessionQuery', 'webServer']

function pad(value) {
  return value < 10 ? '0' + value : String(value)
}

function dayKey(time) {
  const date = new Date(typeof time === 'number' && Number.isFinite(time) ? time : Date.now())
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

function folderName(path) {
  if (typeof path !== 'string' || !path) return null
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : null
}

/** Границы локальных суток для быстрой проверки «событие за сегодня». */
function localDayBounds(time) {
  const start = new Date(time)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start.getTime())
  end.setDate(end.getDate() + 1)
  return { start: start.getTime(), end: end.getTime() }
}

function hostTimeZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone ? zone : null
  } catch (error) {
    return null
  }
}

function beijingDayKey(time) {
  const date = new Date(time + 8 * 60 * 60 * 1000)
  return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate())
}

function measureUsage(usage) {
  let skipped = 0
  function read(name, required) {
    const value = usage[name]
    if (value === undefined || value === null) {
      if (required) skipped += 1
      return 0
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      skipped += 1
      return 0
    }
    return value
  }
  const tokens = {
    input: read('inputTokens', true),
    output: read('outputTokens', true),
    cacheRead: read('cacheReadTokens', false),
    cacheWrite: read('cacheWriteTokens', false),
  }
  return { skipped, tokens }
}

function emptyTokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
}

function emptyTotals() {
  return {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    toolCalls: 0,
    models: {},
  }
}

function addTokens(target, tokens) {
  target.input += tokens.input
  target.cacheRead += tokens.cacheRead
  target.cacheWrite += tokens.cacheWrite
  target.output += tokens.output
}

function hasTokens(tokens) {
  return !!(tokens && (tokens.input || tokens.cacheRead || tokens.cacheWrite || tokens.output))
}

function addModelUsage(groups, model, rateKey, tokens) {
  if (!hasTokens(tokens)) return
  let byRate = groups[model]
  if (!byRate) byRate = groups[model] = { peak: emptyTokens(), offPeak: emptyTokens() }
  const target = byRate[rateKey] || byRate.offPeak
  target.input += tokens.input
  target.cacheRead += tokens.cacheRead
  target.cacheWrite += tokens.cacheWrite
  target.output += tokens.output
}

function isPeakTime(time, pricing) {
  if (CN_HOLIDAYS.has(beijingDayKey(time))) return false
  const date = new Date(time)
  const weekdays = Array.isArray(pricing.peakWeekdays) ? pricing.peakWeekdays : DEFAULT_PEAK_WEEKDAYS
  if (weekdays.indexOf(date.getUTCDay()) === -1) return false
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes()
  const windows = Array.isArray(pricing.peakWindowsUtc) ? pricing.peakWindowsUtc : DEFAULT_PEAK_WINDOWS
  for (const window of windows) {
    if (!Array.isArray(window) || window.length < 2) continue
    if (minutes >= window[0] && minutes < window[1]) return true
  }
  return false
}

/** Модель и провайдер берутся из источника сообщения ассистента. */
function eventModel(event) {
  const message = event && event.data && event.data.message
  const source = message && message.source
  const model =
    source && typeof source.model === 'string' && source.model.trim()
      ? source.model.trim().toLowerCase()
      : 'unknown'
  const provider =
    source && typeof source.provider === 'string' && source.provider.trim()
      ? source.provider.trim().toLowerCase()
      : ''
  return { provider, model }
}

/**
 * Официальные тарифы DeepSeek применимы к прямым провайдерам DeepSeek.
 * Для остальных провайдеров провайдер входит в ключ, поэтому клиент не
 * сопоставит такую модель с тарифами DeepSeek.
 */
function isDirectDeepSeekProvider(provider) {
  return DEEPSEEK_DIRECT_PROVIDERS.has(provider)
}

function modelKey(info) {
  if (isDirectDeepSeekProvider(info.provider)) return info.model
  return (info.provider || UNKNOWN_PROVIDER) + MODEL_KEY_SEP + info.model
}

function modelDisplayName(info) {
  if (info.model === 'unknown') return info.model
  if (isDirectDeepSeekProvider(info.provider)) return info.model
  return (info.provider || UNKNOWN_PROVIDER) + '/' + info.model
}

function tariffHistoryFor(time) {
  if (time >= CURRENT_TARIFF_START_UTC) return null
  let found = null
  for (const entry of TARIFF_HISTORY) {
    if (entry.effectiveFromUtc <= time) found = entry
  }
  return found
}

function historicalModelMatch(model, models) {
  if (models[model]) return model
  const names = Object.keys(models)
  if (/(^|[-_.])flash($|[-_.0-9])/.test(model)) {
    return names.find((name) => /(^|[-_.])flash($|[-_.0-9])/.test(name)) || null
  }
  if (/(^|[-_.])pro($|[-_.0-9])/.test(model)) {
    return names.find((name) => /(^|[-_.])pro($|[-_.0-9])/.test(name)) || null
  }
  return null
}

function historicalTariffKey(model, effectiveFromUtc) {
  return model + '@' + new Date(effectiveFromUtc).toISOString().slice(0, 10)
}

/** Общая заготовка строки сессии: поля заголовка и нулевые счётчики. */
function baseRow(header) {
  const createdAt =
    typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : 0
  return {
    id: header.id,
    createdAt,
    lastActiveAt: createdAt,
    folder: folderName(header.cwd),
    origin: header.origin || null,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    toolCalls: 0,
    models: {},
    modelNames: [],
    today: emptyTotals(),
    skippedUsage: 0,
    error: null,
  }
}

function foldSession(header, events, context) {
  const row = baseRow(header)
  const today = row.today
  const seenModels = new Set()
  const list = Array.isArray(events) ? events : []
  for (let index = 0; index < list.length; index += 1) {
    const event = list[index]
    if (!event || typeof event.type !== 'string') continue
    const time =
      typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : row.lastActiveAt
    if (time > row.lastActiveAt) row.lastActiveAt = time
    const isToday = time >= context.todayStart && time < context.todayEnd

    if (event.type === 'tool/call') {
      row.toolCalls += 1
      if (isToday) today.toolCalls += 1
      continue
    }
    if (event.type !== 'assistant/message') continue

    row.requests += 1
    if (isToday) today.requests += 1

    const info = eventModel(event)
    const model = modelKey(info)
    if (info.model !== 'unknown' && !seenModels.has(model)) {
      seenModels.add(model)
      row.modelNames.push(modelDisplayName(info))
    }

    const data = event.data || null
    const usage = data && data.usage ? data.usage : null
    if (!usage) continue
    const measured = measureUsage(usage)
    row.skippedUsage += measured.skipped
    const tokens = measured.tokens
    if (!hasTokens(tokens)) continue

    addTokens(row, tokens)
    const beforePeakPricing = time < PEAK_PRICING_START_UTC
    let usageGroup = beforePeakPricing ? BEFORE_PEAK_GROUP : model
    if (!beforePeakPricing && isDirectDeepSeekProvider(info.provider)) {
      const period = tariffHistoryFor(time)
      if (period) {
        const matched = historicalModelMatch(info.model, period.models)
        usageGroup = historicalTariffKey(matched || info.model, period.effectiveFromUtc)
      }
    }
    const rateKey = beforePeakPricing ? 'offPeak' : isPeakTime(time, context.pricing) ? 'peak' : 'offPeak'
    addModelUsage(row.models, usageGroup, rateKey, tokens)
    if (isToday) {
      addTokens(today, tokens)
      addModelUsage(today.models, usageGroup, rateKey, tokens)
    }
  }
  return row
}

function blankRow(header, message) {
  return Object.assign(baseRow(header), { error: message })
}

function errorText(error) {
  if (!error) return 'неизвестная ошибка'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message) return error.message
  return String(error)
}

/**
 * Ограниченный параллелизм: читаем не больше `limit` журналов одновременно,
 * но порядок результатов сохраняем.
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0

  async function run() {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index], index)
    }
  }

  const workers = []
  const size = Math.min(limit, items.length)
  for (let index = 0; index < size; index += 1) workers.push(run())
  await Promise.all(workers)
  return results
}

function parseDecimal(raw) {
  const cleaned = String(raw || '').replace(/[^0-9.,]/g, '')
  if (!cleaned) return null
  const normalized = cleaned.indexOf('.') >= 0 ? cleaned.replace(/,/g, '') : cleaned.replace(',', '.')
  const value = Number(normalized)
  return Number.isFinite(value) ? value : null
}

function cleanCell(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\*+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function cleanModelName(value) {
  return cleanCell(value)
    .replace(/\(\d+\)$/, '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

/** Разбирает Markdown-таблицу официальной страницы цен DeepSeek. */
export function parsePricingMarkdown(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  const rows = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|')) {
      rows.push(
        trimmed
          .slice(1, -1)
          .split('|')
          .map((cell) => cell.trim()),
      )
    }
  }

  let modelIndexes = []
  let modelNames = []
  for (const cells of rows) {
    if (cleanCell(cells[0]).toUpperCase() !== 'MODEL') continue
    for (let index = 0; index < cells.length; index += 1) {
      const name = cleanModelName(cells[index])
      if (name && name.toUpperCase() !== 'MODEL' && /^[a-z0-9][a-z0-9._-]*$/.test(name)) {
        modelIndexes.push(index)
        modelNames.push(name)
      }
    }
    if (modelNames.length) break
  }
  if (!modelNames.length) throw new Error('в ответе нет таблицы моделей')

  const models = {}
  for (const name of modelNames) {
    models[name] = {
      cacheHit: { peak: null, offPeak: null },
      cacheMiss: { peak: null, offPeak: null },
      output: { peak: null, offPeak: null },
    }
  }

  for (const cells of rows) {
    if (!/^PRICING/i.test(cleanCell(cells[0]))) continue
    const joined = cells.join(' ')
    let kind = null
    if (/INPUT TOKENS/i.test(joined) && /CACHE HIT/i.test(joined)) kind = 'cacheHit'
    else if (/INPUT TOKENS/i.test(joined) && /CACHE MISS/i.test(joined)) kind = 'cacheMiss'
    else if (/OUTPUT TOKENS/i.test(joined)) kind = 'output'
    if (!kind) continue

    const rateCell = cells.find((cell) => /^(OFF[- ]?PEAK|PEAK)$/i.test(cleanCell(cell)))
    if (!rateCell) continue
    const rate = /^OFF/i.test(cleanCell(rateCell)) ? 'offPeak' : 'peak'

    for (let modelIndex = 0; modelIndex < modelNames.length; modelIndex += 1) {
      const value = parseDecimal(cells[modelIndexes[modelIndex]])
      if (value == null) continue
      models[modelNames[modelIndex]][kind][rate] = value
    }
  }

  for (const name of modelNames) {
    for (const kind of ['cacheHit', 'cacheMiss', 'output']) {
      for (const rate of ['peak', 'offPeak']) {
        if (models[name][kind][rate] == null) {
          throw new Error('не хватает цены ' + kind + '/' + rate + ' для модели ' + name)
        }
      }
    }
  }

  const flat = String(text || '').replace(/\s+/g, ' ')
  let peakWindowsUtc = DEFAULT_PEAK_WINDOWS
  const windowText = /Peak hours are\s+(.+?)\s+UTC/i.exec(flat)
  if (windowText) {
    const found = []
    const pattern = /(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/g
    let match
    while ((match = pattern.exec(windowText[1]))) {
      const start = Number(match[1]) * 60 + Number(match[2])
      const end = Number(match[3]) * 60 + Number(match[4])
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) found.push([start, end])
    }
    if (found.length) peakWindowsUtc = found
  }

  const peakWeekdays = /Monday\s+(?:through|to)\s+Friday/i.test(flat)
    ? [1, 2, 3, 4, 5]
    : DEFAULT_PEAK_WEEKDAYS

  return { models, peakWindowsUtc, peakWeekdays }
}

/** Разбирает XML ЦБ РФ (windows-1251); нужны только ASCII-поля USD. */
export function parseCbrXml(text) {
  const source = String(text || '')
  const dateMatch = /<ValCurs[^>]*\bDate="([^"]+)"/i.exec(source)
  const blocks = source.split(/<Valute\b/i).slice(1)
  const usd = blocks.find((block) => /<CharCode>\s*USD\s*<\/CharCode>/i.test(block))
  if (!usd) throw new Error('курс USD не найден в ответе ЦБ')
  const nominalMatch = /<Nominal>\s*([0-9]+)\s*<\/Nominal>/i.exec(usd)
  const valueMatch = /<Value>\s*([0-9.,]+)\s*<\/Value>/i.exec(usd)
  const nominal = nominalMatch ? Number(nominalMatch[1]) : 1
  const value = valueMatch ? parseDecimal(valueMatch[1]) : null
  if (value == null || !(value > 0) || !(nominal > 0)) throw new Error('не удалось разобрать курс USD')
  return {
    usdRub: value / nominal,
    date: dateMatch ? dateMatch[1] : '',
    source: RATE_URL,
  }
}

async function readLimitedBody(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_FETCH_BYTES) throw new Error('ответ слишком большой')
    return buffer
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > MAX_FETCH_BYTES) {
        try {
          await reader.cancel()
        } catch (error) {
          /* поток уже закрыт */
        }
        throw new Error('ответ слишком большой')
      }
      chunks.push(chunk)
    }
  } finally {
    try {
      reader.releaseLock?.()
    } catch (error) {
      /* освобождение блокировки не должно скрывать исходную ошибку */
    }
  }
  return Buffer.concat(chunks)
}

async function fetchBytes(url) {
  if (typeof fetch !== 'function') throw new Error('fetch недоступен')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'text/plain, application/xml, */*',
        'user-agent': 'DSH-expenses-panel/1.0',
      },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return await readLimitedBody(response)
  } finally {
    clearTimeout(timer)
  }
}

export function apply(ctx) {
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
        models[historicalTariffKey(name, entry.effectiveFromUtc)] = entry.models[name]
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
