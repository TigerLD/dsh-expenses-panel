/**
 * Парсеры внешних источников: страница цен DeepSeek и XML ЦБ РФ.
 * Вынесены из index.js для переиспользования и тестируемости.
 */

const PRICING_URL = 'https://api-docs.deepseek.com/quick_start/pricing.md'
const RATE_URL = 'https://www.cbr.ru/scripts/XML_daily.asp'

const DEFAULT_PEAK_WINDOWS = [[60, 240], [360, 600]]
const DEFAULT_PEAK_WEEKDAYS = [1, 2, 3, 4, 5]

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
  let peakWindowsConfirmed = false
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
    if (found.length) {
      peakWindowsUtc = found
      peakWindowsConfirmed = true
    }
  }

  const peakWeekdaysConfirmed = /Monday\s+(?:through|to)\s+Friday/i.test(flat)
  const peakWeekdays = peakWeekdaysConfirmed ? [1, 2, 3, 4, 5] : DEFAULT_PEAK_WEEKDAYS

  return { models, peakWindowsUtc, peakWeekdays, peakWindowsConfirmed, peakWeekdaysConfirmed }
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

export { PRICING_URL, RATE_URL }
