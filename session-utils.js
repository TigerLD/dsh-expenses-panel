/**
 * Утилиты обработки сессий: токены, модели, тарифы, агрегация.
 * Вынесены из index.js.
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
  TARIFF_HISTORY,
  V4_PRO_FLASH_ROUTING_START_UTC,
} from './constants.js'
import { beijingDayKey } from './date-utils.js'

function pad(value) {
  return value < 10 ? '0' + value : String(value)
}

function folderName(path) {
  if (typeof path !== 'string' || !path) return null
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : null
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
    models: Object.create(null),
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

function requestModelInfo(event) {
  const data = event && event.data
  let provider = ''
  let model = ''
  if (event && event.type === 'request/header') {
    const config = data && data.header && data.header.config
    provider = config && typeof config.provider === 'string' ? config.provider : ''
    model = config && typeof config.model === 'string' ? config.model : ''
  } else if (event && event.type === 'request/context') {
    provider = data && typeof data.provider === 'string' ? data.provider : ''
    model = data && typeof data.model === 'string' ? data.model : ''
  }
  if (!model.trim()) return null
  return {
    provider: provider.trim().toLowerCase(),
    model: model.trim().toLowerCase(),
  }
}

function streamUsage(stream) {
  if (!Array.isArray(stream)) return null
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === 'usage') {
      return record.chunk.usage || null
    }
  }
  return null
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

/**
 * Синхронно с modelFamily в client.js; общая таблица test/model-match-cases.json.
 * Нечёткое семейство определяется только для имён deepseek…, а flash/pro —
 * отдельный сегмент имени, не подстрока.
 */
function modelFamily(value) {
  const name = String(value || '').trim().toLowerCase()
  if (!name.startsWith('deepseek')) return null
  if (/(^|[-_.])flash($|[-_.0-9])/.test(name)) return 'flash'
  if (/(^|[-_.])pro($|[-_.0-9])/.test(name)) return 'pro'
  return null
}

function historicalModelMatch(model, models) {
  if (Object.prototype.hasOwnProperty.call(models, model)) return model
  const family = modelFamily(model)
  if (!family) return null
  return Object.keys(models).find((name) => modelFamily(name) === family) || null
}

function historicalTariffKey(model, effectiveFromUtc) {
  return model + '@' + new Date(effectiveFromUtc).toISOString().slice(0, 10)
}

/** Общая заготовка строки сессии: поля заголовка и нулевые счётчики. */
function baseRow(header) {
  const createdAt =
    typeof header.createdAt === 'number' &&
    Number.isSafeInteger(header.createdAt) &&
    header.createdAt >= 0 &&
    header.createdAt <= 8.64e15
      ? header.createdAt
      : 0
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
    models: Object.create(null),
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
  let currentModel = null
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
    if (event.type === 'request/header' || event.type === 'request/context') {
      const info = requestModelInfo(event)
      if (info) currentModel = info
      continue
    }
    if (event.type === 'assistant/attempt') {
      row.requests += 1
      if (isToday) today.requests += 1
      const info = currentModel || { provider: '', model: 'unknown' }
      const model = modelKey(info)
      if (info.model !== 'unknown' && !seenModels.has(model)) {
        seenModels.add(model)
        row.modelNames.push(modelDisplayName(info))
      }
      const usage = streamUsage(event.data && event.data.stream)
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
      continue
    }
    if (event.type !== 'assistant/message') continue

    row.requests += 1
    if (isToday) today.requests += 1

    const info = eventModel(event)
    if (info.model !== 'unknown') currentModel = info
    const model = modelKey(info)
    if (info.model !== 'unknown' && !seenModels.has(model)) {
      seenModels.add(model)
      row.modelNames.push(modelDisplayName(info))
    }

    const data = event.data || null
    const usage = data && (data.usage || streamUsage(data.stream))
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
    // Маршрутизация v4-pro -> Flash не применяется: по уточнению DeepSeek от 10.09.2026
    // V4 Pro продолжает работу после 14.09.2026 с прежней тарификацией.
    // if (!beforePeakPricing && isDirectDeepSeekProvider(info.provider) && shouldRouteV4ProToFlash(time)) {
    //   usageGroup = 'deepseek-v4-flash' // будет тарифицироваться как Flash
    // }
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

function measureUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return { skipped: 1, tokens: emptyTokens() }
  }
  let skipped = 0
  function read(name) {
    const value = usage[name]
    if (value === undefined || value === null) return 0
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      skipped += 1
      return 0
    }
    return value
  }
  const tokens = {
    input: read('inputTokens'),
    output: read('outputTokens'),
    cacheRead: read('cacheReadTokens'),
    cacheWrite: read('cacheWriteTokens'),
  }
  return { skipped, tokens }
}

/** Проверяет, не устарел ли список праздников КНР. */
const HOLIDAYS_WARNING_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000

function holidaysExpireSoon(now = Date.now()) {
  const latest = Array.from(CN_HOLIDAYS).sort().pop()
  if (!latest) return true
  const latestTime = Date.parse(latest + 'T23:59:59+08:00')
  return !(latestTime - now >= HOLIDAYS_WARNING_DAYS * DAY_MS)
}

function checkHolidaysFreshness(logger, now = Date.now()) {
  const latest = Array.from(CN_HOLIDAYS).sort().pop()
  if (latest) {
    const latestTime = Date.parse(latest + 'T23:59:59+08:00')
    if (Number.isFinite(latestTime) && now > latestTime) {
      logger?.warn?.('expenses-panel: список праздников КНР устарел (последняя дата %s), добавьте даты для следующих лет', latest)
    } else if (holidaysExpireSoon(now)) {
      logger?.warn?.('expenses-panel: список праздников КНР заканчивается (последняя дата %s), добавьте даты для следующих лет', latest)
    }
  }
}

/**
 * Историческая проверка даты из первоначального анонса v4.1-Flash.
 * Не применяется: по уточнению DeepSeek от 10.09.2026 V4 Pro продолжает
 * работу после 14.09.2026 с прежней тарификацией.
 */
function shouldRouteV4ProToFlash(time) {
  return time >= V4_PRO_FLASH_ROUTING_START_UTC
}

export {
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
  checkHolidaysFreshness,
  holidaysExpireSoon,
  shouldRouteV4ProToFlash,
}
