import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { parseCbrXml, parsePricingMarkdown } from '../parsers.js'
import { PRICING_URL, RATE_URL } from '../constants.js'
import * as indexModule from '../index.js'

const fixture = readFileSync(new URL('./fixtures/pricing.md', import.meta.url), 'utf8')

function pricingTable(models, rows, footnote = true) {
  const lines = [
    '| ' + ['MODEL', 'MODEL', 'MODEL', ...models].join(' | ') + ' |',
    '| ' + new Array(3 + models.length).fill('---').join(' | ') + ' |',
    ...rows.map(([label, rate, ...prices]) => {
      return '| ' + ['PRICING(2)', label, rate, ...prices.map((price) => '$' + price)].join(' | ') + ' |'
    }),
  ]
  if (footnote) {
    lines.push('')
    lines.push('Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.')
  }
  return lines.join('\n')
}

const ROWS = [
  ['1M INPUT TOKENS / (CACHE HIT)', 'OFF-PEAK', '0.003', '0.022', '0.03'],
  ['1M INPUT TOKENS / (CACHE HIT)', 'PEAK', '0.006', '0.044', '0.06'],
  ['1M INPUT TOKENS / (CACHE MISS)', 'OFF-PEAK', '0.15', '0.66', '0.5'],
  ['1M INPUT TOKENS / (CACHE MISS)', 'PEAK', '0.3', '1.32', '1'],
  ['1M OUTPUT TOKENS', 'OFF-PEAK', '0.6', '1.98', '1.5'],
  ['1M OUTPUT TOKENS', 'PEAK', '1.2', '3.96', '3'],
]

test('парсер реальной страницы цен (снимок test/fixtures/pricing.md)', () => {
  const parsed = parsePricingMarkdown(fixture)
  assert.deepEqual(Object.keys(parsed.models).sort(), ['deepseek-flash', 'deepseek-v4-pro'])
  assert.equal(parsed.models['deepseek-flash'].cacheHit.peak, 0.006)
  assert.equal(parsed.models['deepseek-flash'].cacheHit.offPeak, 0.003)
  assert.equal(parsed.models['deepseek-flash'].cacheMiss.peak, 0.3)
  assert.equal(parsed.models['deepseek-flash'].cacheMiss.offPeak, 0.15)
  assert.equal(parsed.models['deepseek-flash'].output.peak, 1.2)
  assert.equal(parsed.models['deepseek-flash'].output.offPeak, 0.6)
  assert.equal(parsed.models['deepseek-v4-pro'].cacheHit.peak, 0.044)
  assert.equal(parsed.models['deepseek-v4-pro'].cacheMiss.offPeak, 0.66)
  assert.equal(parsed.models['deepseek-v4-pro'].output.peak, 3.96)
  assert.deepEqual(parsed.peakWindowsUtc, [[60, 240], [360, 600]])
  assert.deepEqual(parsed.peakWeekdays, [1, 2, 3, 4, 5])
  assert.equal(parsed.peakWindowsConfirmed, true)
  assert.equal(parsed.peakWeekdaysConfirmed, true)
  assert.equal(parsed.peakHolidaysConfirmed, true)
})

test('парсер поддерживает третью модель', () => {
  const parsed = parsePricingMarkdown(
    pricingTable(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-extra'], ROWS),
  )
  assert.equal(parsed.models['deepseek-extra'].cacheHit.peak, 0.06)
  assert.equal(parsed.models['deepseek-extra'].cacheMiss.offPeak, 0.5)
  assert.equal(parsed.models['deepseek-extra'].output.peak, 3)
})

test('парсер поддерживает перестановку колонок моделей', () => {
  const reorderedRows = ROWS.map(([label, rate, ...prices]) => [
    label,
    rate,
    prices[1],
    prices[0],
    prices[2],
  ])
  const parsed = parsePricingMarkdown(
    pricingTable(['deepseek-v4-pro', 'deepseek-flash', 'deepseek-extra'], reorderedRows),
  )
  assert.equal(parsed.models['deepseek-flash'].cacheMiss.peak, 0.3)
  assert.equal(parsed.models['deepseek-v4-pro'].cacheMiss.peak, 1.32)
  assert.equal(parsed.models['deepseek-extra'].output.offPeak, 1.5)
})

test('парсер видит модели и цены при произвольном порядке колонок и без внешних pipe', () => {
  const reordered = pricingTable(['deepseek-flash', 'deepseek-v4-pro'], ROWS)
    .split('\n')
    .map((line) => {
      if (!line.trim().startsWith('|')) return line
      const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim())
      const order = [3, 0, 1, 2, 4]
      return '| ' + order.map((index) => cells[index]).join(' | ') + ' |'
    })
    .join('\n')
  const parsed = parsePricingMarkdown(reordered)
  assert.equal(parsed.models['deepseek-flash'].cacheMiss.peak, 0.3)
  assert.equal(parsed.models['deepseek-v4-pro'].output.offPeak, 1.98)

  const withoutOuterPipes = pricingTable(['deepseek-flash', 'deepseek-v4-pro'], ROWS)
    .replace(/^\|(.*)\|$/gm, '$1')
  const parsedWithoutPipes = parsePricingMarkdown(withoutOuterPipes)
  assert.equal(parsedWithoutPipes.models['deepseek-flash'].cacheHit.peak, 0.006)
  assert.equal(parsedWithoutPipes.models['deepseek-v4-pro'].cacheHit.offPeak, 0.022)
})

test('без строк PEAK парсер сообщает понятную ошибку', () => {
  const withoutPeak = pricingTable(
    ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-extra'],
    ROWS.filter(([, rate]) => rate !== 'PEAK'),
  )
  assert.throws(() => parsePricingMarkdown(withoutPeak), /не хватает цены .*peak/)
})

test('служебные slug-ячейки заголовка (UNIT/PRICE/PRICING) не становятся моделями', () => {
  const table = [
    '| MODEL | MODEL | MODEL | UNIT | PRICE | PRICING | deepseek-flash | deepseek-v4-pro |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...ROWS.map(([label, rate, ...prices]) => {
      return '| ' + ['PRICING(2)', label, rate, 'tokens', 'USD', 'per 1M', ...prices.map((price) => '$' + price)].join(' | ') + ' |'
    }),
    '',
    'Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.',
  ].join('\n')
  const parsed = parsePricingMarkdown(table)
  assert.deepEqual(Object.keys(parsed.models).sort(), ['deepseek-flash', 'deepseek-v4-pro'])
  assert.equal(parsed.models['deepseek-flash'].cacheMiss.peak, 0.3)
  assert.equal(parsed.models['deepseek-v4-pro'].output.offPeak, 1.98)
  assert.equal(parsed.partial, false)
  assert.deepEqual(parsed.skippedModels, [])
})

test('неполная колонка новой модели пропускается, остальные модели остаются', () => {
  const rows = ROWS.map(([label, rate, ...prices]) => [
    label,
    rate,
    prices[0],
    prices[1],
    '',
  ])
  const parsed = parsePricingMarkdown(
    pricingTable(['deepseek-flash', 'deepseek-v4-pro', 'deepseek-new'], rows),
  )
  assert.deepEqual(Object.keys(parsed.models).sort(), ['deepseek-flash', 'deepseek-v4-pro'])
  assert.equal(parsed.models['deepseek-flash'].cacheHit.peak, 0.006)
  assert.equal(parsed.models['deepseek-v4-pro'].cacheMiss.offPeak, 0.66)
  assert.equal(parsed.partial, true)
  assert.deepEqual(parsed.skippedModels, ['deepseek-new'])
})

test('без сноски о пиковых часах используются резервные значения с явным флагом', () => {
  const withoutFootnote = fixture.replace(/^\(2\) Off-peak rates.*$/m, '')
  const parsed = parsePricingMarkdown(withoutFootnote)
  assert.deepEqual(parsed.peakWindowsUtc, [[60, 240], [360, 600]])
  assert.deepEqual(parsed.peakWeekdays, [1, 2, 3, 4, 5])
  assert.equal(parsed.peakWindowsConfirmed, false)
  assert.equal(parsed.peakWeekdaysConfirmed, false)
  assert.equal(parsed.peakHolidaysConfirmed, false)
})

test('изменённое расписание не выдаётся за подтверждённое', () => {
  const changed = fixture.replace(
    /Peak hours are .*$/m,
    'Peak hours are described in the billing help center.',
  )
  const parsed = parsePricingMarkdown(changed)
  assert.deepEqual(parsed.peakWindowsUtc, [[60, 240], [360, 600]])
  assert.equal(parsed.peakWindowsConfirmed, false)
})

test('подтверждение правила праздников не зависит от расписания', () => {
  const changed = fixture.replace(/excluding Chinese public holidays/, 'with special rules')
  const parsed = parsePricingMarkdown(changed)
  assert.equal(parsed.peakWindowsConfirmed, true)
  assert.equal(parsed.peakWeekdaysConfirmed, true)
  assert.equal(parsed.peakHolidaysConfirmed, false)
})

test('некорректные интервалы не считаются подтверждённым расписанием', () => {
  const schedules = [
    '01:00 - 04:00 and 06:00 to 10:00',
    '01:00 - 04:00 and 06:00 - 25:00',
    '01:00 - 04:00 and 06:60 - 10:00',
    '01:00 - 04:00 and 06:00 - 06:00',
    '01:00 - 04:00 and 03:00 - 05:00',
    '01:00 - 04:00 and 01:00 - 04:00',
  ]
  for (const schedule of schedules) {
    const text = fixture.replace(/Peak hours are .*? UTC/, 'Peak hours are ' + schedule + ' UTC')
    const parsed = parsePricingMarkdown(text)
    assert.equal(parsed.peakWindowsConfirmed, false, schedule)
    assert.deepEqual(parsed.peakWindowsUtc, [[60, 240], [360, 600]], schedule)
  }
})

test('неизвестные дни недели не подтверждают расписание', () => {
  const changed = fixture.replace(
    'Monday through Friday',
    'Monday through Friday and Sunday',
  )
  const parsed = parsePricingMarkdown(changed)
  assert.equal(parsed.peakWindowsConfirmed, true)
  assert.equal(parsed.peakWeekdaysConfirmed, false)
  assert.deepEqual(parsed.peakWeekdays, [1, 2, 3, 4, 5])
})

test('корректное расписание в другом порядке остаётся подтверждённым', () => {
  const text = fixture.replace(
    /Peak hours are .*? UTC/,
    'Peak hours are 06:00 - 10:00 UTC and 01:00 - 04:00 UTC',
  )
  const parsed = parsePricingMarkdown(text)
  assert.equal(parsed.peakWindowsConfirmed, true)
  assert.deepEqual(parsed.peakWindowsUtc, [[360, 600], [60, 240]])
  const simple = fixture.replace(
    /Peak hours are .*? UTC/,
    'Peak hours are 06:00 - 10:00 and 01:00 - 04:00 UTC',
  )
  const parsedSimple = parsePricingMarkdown(simple)
  assert.equal(parsedSimple.peakWindowsConfirmed, true)
  assert.deepEqual(parsedSimple.peakWindowsUtc.sort((a, b) => a[0] - b[0]), [[60, 240], [360, 600]])
})

test('постороннее 9:00–17:00 после фразы о пиковых часах не меняет окна', () => {
  const text = fixture + '\n\nЧасы поддержки: 9:00–17:00 по местному времени.\n'
  const parsed = parsePricingMarkdown(text)
  assert.deepEqual(parsed.peakWindowsUtc, [[60, 240], [360, 600]])
  assert.equal(parsed.peakWindowsConfirmed, true)
})

test('цены не склеивают лишние цифры и не теряют знак', () => {
  const commaThousands = ROWS.map((row) => [
    row[0],
    row[1],
    row[2],
    row[3] === '1.32' ? '1,320' : row[3],
  ])
  const parsed = parsePricingMarkdown(
    pricingTable(['deepseek-flash', 'deepseek-v4-pro'], commaThousands),
  )
  assert.equal(parsed.models['deepseek-v4-pro'].cacheMiss.peak, 1320)

  const negative = ROWS.map((row) => [
    row[0],
    row[1],
    row[2] === '0.003' ? '-0.003' : row[2],
    row[3],
  ])
  const parsedNegative = parsePricingMarkdown(
    pricingTable(['deepseek-flash', 'deepseek-v4-pro'], negative),
  )
  assert.deepEqual(Object.keys(parsedNegative.models), ['deepseek-v4-pro'])
  assert.equal(parsedNegative.models['deepseek-v4-pro'].cacheMiss.peak, 1.32)
  assert.equal(parsedNegative.partial, true)
  assert.deepEqual(parsedNegative.skippedModels, ['deepseek-flash'])
  const trailing = ROWS.map((row) => [
    row[0],
    row[1],
    row[2] === '0.003' ? '0.003 (1)' : row[2],
    row[3],
  ])
  const parsedTrailing = parsePricingMarkdown(
    pricingTable(['deepseek-flash', 'deepseek-v4-pro'], trailing),
  )
  assert.deepEqual(Object.keys(parsedTrailing.models), ['deepseek-v4-pro'])
  assert.equal(parsedTrailing.models['deepseek-v4-pro'].output.offPeak, 1.98)
  assert.equal(parsedTrailing.partial, true)
  assert.deepEqual(parsedTrailing.skippedModels, ['deepseek-flash'])
})

test('курс ЦБ с Nominal ≠ 1 и запятой в Value', () => {
  const xml =
    '<ValCurs Date="16.12.2026"><Valute ID="R01235"><CharCode>USD</CharCode>' +
    '<Nominal>10</Nominal><Value>833,603</Value></Valute></ValCurs>'
  const parsed = parseCbrXml(xml)
  assert.equal(parsed.usdRub, 83.3603)
  assert.equal(parsed.date, '16.12.2026')
})

test('курс ЦБ без Nominal или вне допустимого диапазона отклоняется', () => {
  assert.throws(
    () =>
      parseCbrXml(
        '<ValCurs><Valute><CharCode>USD</CharCode><Value>83,3603</Value></Valute></ValCurs>',
      ),
    /Nominal/,
  )
  const xml = (value) =>
    '<ValCurs><Valute><CharCode>USD</CharCode><Nominal>1</Nominal><Value>' +
    value +
    '</Value></Valute></ValCurs>'
  assert.throws(() => parseCbrXml(xml('0.01')), /диапазона/)
  assert.throws(() => parseCbrXml(xml('100000')), /диапазона/)
  assert.equal(parseCbrXml(xml('83,3603')).usdRub, 83.3603)
})

test('URL источников объявлены только в constants.js, а парсеры не реэкспортируются из index.js', () => {
  const parsersSource = readFileSync(new URL('../parsers.js', import.meta.url), 'utf8')
  assert.match(
    parsersSource,
    /import\s*\{[^}]*\bPRICING_URL\b[^}]*\bRATE_URL\b[^}]*\}\s*from\s*'\.\/constants\.js'/,
  )
  assert.doesNotMatch(parsersSource, /\b(?:const|let|var)\s+(?:PRICING_URL|RATE_URL)\b/)
  assert.doesNotMatch(
    parsersSource,
    /\b(?:const|let|var)\s+(?:DEFAULT_PEAK_WINDOWS|DEFAULT_PEAK_WEEKDAYS)\b/,
  )
  assert.match(parsersSource, /\bDEFAULT_PEAK_WINDOWS\b[\s\S]*from '\.\/constants\.js'/)
  assert.doesNotMatch(parsersSource, /export\s*\{[^}]*\b(?:PRICING_URL|RATE_URL)\b[^}]*\}/)
  assert.equal(parsePricingMarkdown(fixture).source, PRICING_URL)
  assert.equal(
    parseCbrXml(
      '<ValCurs><Valute><CharCode>USD</CharCode><Nominal>1</Nominal><Value>80</Value></Valute></ValCurs>',
    ).source,
    RATE_URL,
  )
  assert.equal('parsePricingMarkdown' in indexModule, false)
  assert.equal('parseCbrXml' in indexModule, false)
})
