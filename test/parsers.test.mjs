import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { parseCbrXml, parsePricingMarkdown } from '../parsers.js'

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

test('без строк PEAK парсер сообщает понятную ошибку', () => {
  const withoutPeak = pricingTable(
    ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-extra'],
    ROWS.filter(([, rate]) => rate !== 'PEAK'),
  )
  assert.throws(() => parsePricingMarkdown(withoutPeak), /не хватает цены .*peak/)
})

test('без сноски о пиковых часах используются резервные значения с явным флагом', () => {
  const withoutFootnote = fixture.replace(/^\(2\) Off-peak rates.*$/m, '')
  const parsed = parsePricingMarkdown(withoutFootnote)
  assert.deepEqual(parsed.peakWindowsUtc, [[60, 240], [360, 600]])
  assert.deepEqual(parsed.peakWeekdays, [1, 2, 3, 4, 5])
  assert.equal(parsed.peakWindowsConfirmed, false)
  assert.equal(parsed.peakWeekdaysConfirmed, false)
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

test('курс ЦБ с Nominal ≠ 1 и запятой в Value', () => {
  const xml =
    '<ValCurs Date="16.12.2026"><Valute ID="R01235"><CharCode>USD</CharCode>' +
    '<Nominal>10</Nominal><Value>833,603</Value></Valute></ValCurs>'
  const parsed = parseCbrXml(xml)
  assert.equal(parsed.usdRub, 83.3603)
  assert.equal(parsed.date, '16.12.2026')
})
