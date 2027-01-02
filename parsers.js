/**
 * Парсеры внешних источников: страница цен DeepSeek и XML ЦБ РФ.
 * Вынесены из index.js для переиспользования и тестируемости.
 */

import {
  PRICING_URL,
  RATE_URL,
  DEFAULT_PEAK_WINDOWS,
  DEFAULT_PEAK_WEEKDAYS,
} from './constants.js'

function parseDecimal(raw) {
  const cleaned = String(raw || '').replace(/[^0-9.,]/g, '')
  if (!cleaned) return null
  const normalized = cleaned.indexOf('.') >= 0 ? cleaned.replace(/,/g, '') : cleaned.replace(',', '.')
  const value = Number(normalized)
  return Number.isFinite(value) ? value : null
}

function parsePrice(raw) {
  const cleaned = String(raw || '').replace(/<[^>]+>/g, '').replace(/\*+/g, '').trim()
  const match = /^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/.exec(cleaned)
  if (!match) return null
  const value = Number(match[1].replace(/,/g, ''))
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
    let trimmed = line.trim()
    if (trimmed.indexOf('|') < 0) continue
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
    const cells = trimmed.split('|').map((cell) => cell.trim())
    if (cells.length > 1) rows.push(cells)
  }

  let modelIndexes = []
  let modelNames = []
  for (const cells of rows) {
    if (!cells.some((cell) => cleanCell(cell).toUpperCase() === 'MODEL')) continue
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

  const collected = {}
  for (const name of modelNames) {
    collected[name] = {
      cacheHit: { peak: null, offPeak: null },
      cacheMiss: { peak: null, offPeak: null },
      output: { peak: null, offPeak: null },
    }
  }

  for (const cells of rows) {
    if (!cells.some((cell) => /^PRICING/i.test(cleanCell(cell)))) continue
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
      const value = parsePrice(cells[modelIndexes[modelIndex]])
      if (value == null) continue
      collected[modelNames[modelIndex]][kind][rate] = value
    }
  }

  const models = {}
  const skipped = []
  for (const name of modelNames) {
    const prices = collected[name]
    const hasAnyPrice = ['cacheHit', 'cacheMiss', 'output'].some(
      (kind) => prices[kind].peak != null || prices[kind].offPeak != null,
    )
    // Служебные ячейки заголовка (UNIT, PRICE, PRICING) похожи на slug,
    // но у них нет цен: колонкой модели считаем deepseek-* или колонку
    // хотя бы с одной распознанной ценой.
    if (!name.startsWith('deepseek') && !hasAnyPrice) continue
    let missing = null
    for (const kind of ['cacheHit', 'cacheMiss', 'output']) {
      for (const rate of ['peak', 'offPeak']) {
        if (prices[kind][rate] == null) {
          missing = kind + '/' + rate
          break
        }
      }
      if (missing) break
    }
    if (missing) {
      skipped.push({ name, missing })
      continue
    }
    models[name] = prices
  }

  if (!Object.keys(models).length) {
    if (skipped.length) {
      const first = skipped[0]
      throw new Error('не хватает цены ' + first.missing + ' для модели ' + first.name)
    }
    throw new Error('в ответе нет таблицы моделей')
  }

  const flat = String(text || '').replace(/\s+/g, ' ')
  let peakWindowsUtc = DEFAULT_PEAK_WINDOWS
  let peakWindowsConfirmed = false
  const windowText = /Peak hours are\s+([^.]*?)(?:\.|$)/i.exec(flat)
  if (windowText && /\bUTC\b/i.test(windowText[1])) {
    const found = []
    const pattern = /(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/g
    let match
    let invalid = false
    while ((match = pattern.exec(windowText[1]))) {
      const startHour = Number(match[1])
      const startMinute = Number(match[2])
      const endHour = Number(match[3])
      const endMinute = Number(match[4])
      if (
        startHour < 0 || startHour > 23 ||
        endHour < 0 || endHour > 23 ||
        startMinute < 0 || startMinute > 59 ||
        endMinute < 0 || endMinute > 59
      ) {
        invalid = true
        break
      }
      const start = startHour * 60 + startMinute
      const end = endHour * 60 + endMinute
      if (!(end > start)) {
        invalid = true
        break
      }
      found.push([start, end])
    }
    if (!invalid && found.length) {
      const leftover = windowText[1].replace(pattern, ' ')
      if (/\d{1,2}\s*:\s*\d{2}/.test(leftover)) invalid = true
      const ordered = found.slice().sort((left, right) => left[0] - right[0])
      const overlaps = ordered.some((window, index) => index > 0 && window[0] < ordered[index - 1][1])
      if (!invalid && !overlaps) {
        peakWindowsUtc = found
        peakWindowsConfirmed = true
      }
    }
  }

  const scheduleSentence = windowText ? windowText[1] : ''
  const weekdayMatch = /Monday\s+(?:through|to)\s+Friday(?=\s*(?:,|\.|;|$))/i.exec(scheduleSentence)
  let peakWeekdaysConfirmed = Boolean(weekdayMatch)
  if (weekdayMatch) {
    const rest =
      scheduleSentence.slice(0, weekdayMatch.index) +
      scheduleSentence.slice(weekdayMatch.index + weekdayMatch[0].length)
    if (/\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b/i.test(rest)) {
      peakWeekdaysConfirmed = false
    }
  }
  const peakWeekdays = peakWeekdaysConfirmed ? [1, 2, 3, 4, 5] : DEFAULT_PEAK_WEEKDAYS
  const peakHolidaysConfirmed = /excluding\s+Chinese\s+public\s+holidays/i.test(scheduleSentence)

  return {
    source: PRICING_URL,
    models,
    partial: skipped.length > 0,
    skippedModels: skipped.map((item) => item.name),
    peakWindowsUtc,
    peakWeekdays,
    peakWindowsConfirmed,
    peakWeekdaysConfirmed,
    peakHolidaysConfirmed,
  }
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
  if (!nominalMatch) throw new Error('в ответе ЦБ не найден Nominal для USD')
  const nominal = Number(nominalMatch[1])
  const value = valueMatch ? parseDecimal(valueMatch[1]) : null
  if (value == null || !(value > 0) || !Number.isFinite(nominal) || !(nominal > 0)) {
    throw new Error('не удалось разобрать курс USD')
  }
  const usdRub = value / nominal
  if (!Number.isFinite(usdRub) || usdRub < 1 || usdRub > 1000) {
    throw new Error('курс USD вне допустимого диапазона')
  }
  return {
    usdRub,
    date: dateMatch ? dateMatch[1] : '',
    source: RATE_URL,
  }
}
