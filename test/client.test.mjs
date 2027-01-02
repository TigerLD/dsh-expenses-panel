import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { historicalModelMatch } from '../session-utils.js'

let captured = null

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}

await import('../client.js')

class ComponentStub {
  constructor(props) {
    this.props = props
    this.state = {}
  }
}

const ReactStub = {
  createElement: () => null,
  memo: (component) => component,
  Component: ComponentStub,
  Fragment: 'fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

assert.ok(captured, 'client module должен зарегистрироваться в загрузчике')
const plugin = captured.factory((name) => {
  assert.equal(name, 'react')
  return ReactStub
})
const helpers = plugin.__test
assert.ok(helpers, 'клиент должен экспортировать __test')
const packageVersion = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version
const modelMatchCases = JSON.parse(
  readFileSync(new URL('./model-match-cases.json', import.meta.url), 'utf8'),
)

const PRICING = {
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
}

test('форматирование стоимости и времени', () => {
  assert.equal(helpers.formatEstimate(null), '—')
  assert.equal(helpers.formatEstimate({ rub: 12.34, missing: [] }), '12,34 ₽')
  assert.equal(helpers.formatEstimate({ rub: 0, missing: ['model'] }), '—*')
  assert.equal(helpers.formatEstimate({ rub: 12.34, missing: ['model'] }), '12,34 ₽*')
  assert.equal(helpers.formatTokens(1234567).replace(/\s/g, ' '), '1 234 567')

  const ts = Date.UTC(2026, 11, 16, 10, 0, 0) // 16.12.2026 10:00 UTC
  assert.equal(helpers.formatClock(ts, 'UTC'), '10:00')
  assert.equal(helpers.formatClock(ts, 'Europe/Moscow'), '13:00')
  assert.equal(helpers.formatClock(Date.UTC(2026, 11, 16, 22, 0, 0), 'Europe/Moscow'), '01:00')
  const day = helpers.formatDay(ts, 'Europe/Moscow')
  assert.ok(day.includes('16') && day.includes('2026'))

  assert.equal(helpers.dayKeyInZone('UTC', Date.UTC(2026, 11, 16, 22, 0, 0)), '2026-12-16')
  assert.equal(
    helpers.dayKeyInZone('Europe/Moscow', Date.UTC(2026, 11, 16, 22, 0, 0)),
    '2026-12-17',
  )

  const rule = helpers.peakRuleText(
    {
      peakWindowsUtc: [[60, 240], [360, 600]],
      peakWeekdays: [1, 2, 3, 4, 5],
    },
    'Europe/Moscow',
  )
  assert.ok(rule.includes('01:00–04:00'))
  assert.ok(rule.includes('06:00–10:00'))
  assert.ok(rule.includes('04:00–07:00'))
  assert.ok(rule.includes('09:00–13:00'))
  assert.ok(rule.includes('по будням'))
  assert.ok(rule.includes('Праздники КНР не учитываются'))
  const ruleWithHolidays = helpers.peakRuleText(
    {
      peakWindowsUtc: [[60, 240], [360, 600]],
      peakWeekdays: [1, 2, 3, 4, 5],
      peakHolidaysApplied: true,
    },
    'Europe/Moscow',
  )
  assert.ok(ruleWithHolidays.includes('Праздники КНР (по пекинской дате) — непик'))
  assert.equal(ruleWithHolidays.includes('не учитываются'), false)
})

test('в названии панели указана версия плагина', () => {
  assert.equal(helpers.titleWithVersion('Расходы'), `Расходы (${packageVersion})`)
})

test('сопоставление моделей и расчёт стоимости', () => {
  const models = PRICING.models
  assert.equal(helpers.findModelPricing('deepseek-flash', models), models['deepseek-flash'])
  assert.equal(helpers.findModelPricing('deepseek-v4-flash', models), models['deepseek-flash'])
  assert.equal(helpers.findModelPricing('deepseek-v4.1-flash-1214', models), models['deepseek-flash'])
  assert.equal(helpers.findModelPricing('deepseek-v4-pro-0813', models), models['deepseek-v4-pro'])
  assert.equal(helpers.findModelPricing('qwen3-pro', models), null)
  assert.equal(helpers.findModelPricing('deepseek-chat', models), null)
  assert.equal(helpers.findModelPricing('deepseek-prompt-x', models), null)
  assert.equal(helpers.findModelPricing('deepseek-professional', models), null)
  assert.equal(helpers.findModelPricing('our-free-model::deepseek-flash', models), null)
  assert.equal(helpers.modelLabel('our-free-model::deepseek-flash'), 'our-free-model/deepseek-flash')
  assert.equal(helpers.modelLabel('deepseek-flash'), 'deepseek-flash')

  const usage = {
    'deepseek-flash': {
      peak: { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 1000000 },
      offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  }
  const cost = helpers.costOfUsage(usage, PRICING, 100)
  // $0.3 за 1M входа + $1.2 за 1M выхода = $1.5 × 100 ₽/$ = 150 ₽
  assert.ok(Math.abs(cost.rub - 150) < 1e-9)
  assert.deepEqual(cost.missing, [])

  const cacheUsage = {
    'deepseek-flash': {
      peak: { input: 0, cacheRead: 1000000, cacheWrite: 0, output: 0 },
      offPeak: { input: 0, cacheRead: 0, cacheWrite: 1000000, output: 0 },
    },
  }
  const cacheCost = helpers.costOfUsage(cacheUsage, PRICING, 100)
  // $0.006 за кэш-хит + $0.15 за запись в кэш (как cache-miss) = $0.156 × 100
  assert.ok(Math.abs(cacheCost.rub - 15.6) < 1e-9)

  const unknownUsage = {
    'our-free-model::deepseek-flash': {
      peak: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 0 },
      offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  }
  const unknownCost = helpers.costOfUsage(unknownUsage, PRICING, 100)
  assert.equal(unknownCost.rub, 0)
  assert.deepEqual(unknownCost.missing, ['our-free-model/deepseek-flash'])

  const historicalUsage = {
    'before-peak-pricing': {
      peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      offPeak: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 100 },
    },
  }
  const historicalCost = helpers.costOfUsage(historicalUsage, PRICING, 100)
  assert.equal(historicalCost.rub, 0)
  assert.deepEqual(historicalCost.missing, ['до введения пик/непик'])
})

test('общая таблица flash/pro одинаково применяется в historicalModelMatch и findModelPricing', () => {
  const historyModels = { 'deepseek-v4-flash': {}, 'deepseek-v4-pro': {} }
  for (const { model, tier } of modelMatchCases) {
    const expectedClient = tier === 'flash'
      ? PRICING.models['deepseek-flash']
      : tier === 'pro' ? PRICING.models['deepseek-v4-pro'] : null
    const expectedHistorical = tier === 'flash'
      ? 'deepseek-v4-flash'
      : tier === 'pro' ? 'deepseek-v4-pro' : null
    assert.equal(helpers.findModelPricing(model, PRICING.models), expectedClient, 'client: ' + model)
    assert.equal(historicalModelMatch(model, historyModels), expectedHistorical, 'server: ' + model)
  }
})

test('findModelPricing выбирает ключ тарифа по сегменту flash/pro, а не по подстроке', () => {
  const models = {
    'deepseek-flashlight': { ...PRICING.models['deepseek-flash'] },
    'deepseek-professional': { ...PRICING.models['deepseek-v4-pro'] },
    'deepseek-flash': PRICING.models['deepseek-flash'],
    'deepseek-v4-pro': PRICING.models['deepseek-v4-pro'],
  }
  assert.equal(helpers.findModelPricing('deepseek-v4-flash-1214', models), models['deepseek-flash'])
  assert.equal(helpers.findModelPricing('deepseek-v4-pro-0813', models), models['deepseek-v4-pro'])
})

test('стоимость считается по тарифу периода и модели', () => {
  const models = {
    ...PRICING.models,
    'deepseek-v4-flash@2026-08-16': {
      cacheHit: { peak: 0.014, offPeak: 0.007 },
      cacheMiss: { peak: 0.44, offPeak: 0.22 },
      output: { peak: 1.32, offPeak: 0.66 },
    },
  }
  assert.equal(
    helpers.findModelPricing('deepseek-v4-flash@2026-08-16', models),
    models['deepseek-v4-flash@2026-08-16'],
  )
  assert.equal(helpers.findModelPricing('deepseek-v4-flash', models), models['deepseek-flash'])
  assert.equal(
    helpers.modelLabel('deepseek-v4-flash@2026-08-16'),
    'deepseek-v4-flash (тариф с 16.08.2026)',
  )

  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const groups = {
    'deepseek-v4-flash@2026-08-16': {
      peak: { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
      offPeak: { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
    'deepseek-v4-flash': {
      peak: { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
      offPeak: zero,
    },
  }
  const cost = helpers.costOfUsage(groups, { models }, 100)
  assert.equal(cost.rub, 96) // 0.44 + 0.22 + 0.30 = 0.96 USD при курсе 100
  assert.deepEqual(cost.missing, [])
})

test('агрегация по моделям и периодам', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const rows = [
    {
      input: 10,
      cacheRead: 2,
      cacheWrite: 0,
      output: 3,
      requests: 1,
      toolCalls: 1,
      models: {
        'deepseek-flash': {
          peak: { input: 10, cacheRead: 2, cacheWrite: 0, output: 3 },
          offPeak: zero,
        },
      },
      today: {
        input: 10,
        cacheRead: 2,
        cacheWrite: 0,
        output: 3,
        requests: 1,
        toolCalls: 1,
        models: {
          'deepseek-flash': {
            peak: { input: 10, cacheRead: 2, cacheWrite: 0, output: 3 },
            offPeak: zero,
          },
        },
      },
    },
    {
      input: 4,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1,
      requests: 2,
      toolCalls: 0,
      models: {
        'deepseek-v4-pro': {
          peak: zero,
          offPeak: { input: 4, cacheRead: 0, cacheWrite: 0, output: 1 },
        },
      },
      today: {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
        toolCalls: 0,
        models: {},
      },
    },
  ]

  const all = helpers.aggregateRows(rows, (row) => row)
  assert.equal(all.input, 14)
  assert.equal(all.cacheRead, 2)
  assert.equal(all.output, 4)
  assert.equal(all.requests, 3)
  assert.equal(all.toolCalls, 1)
  assert.equal(all.models['deepseek-flash'].peak.input, 10)
  assert.equal(all.models['deepseek-v4-pro'].offPeak.input, 4)

  const today = helpers.aggregateRows(rows, (row) => row.today)
  assert.equal(today.input, 10)
  assert.equal(today.output, 3)
  assert.equal(today.requests, 1)
  assert.equal(today.toolCalls, 1)
  assert.equal(today.models['deepseek-flash'].peak.input, 10)
  assert.equal(today.models['deepseek-v4-pro'], undefined)

  const missing = helpers.collectMissingModels(
    [
      {
        models: {
          'our-free-model::deepseek-flash': {
            peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 },
            offPeak: zero,
          },
        },
      },
    ],
    PRICING,
  )
  assert.deepEqual(missing, ['our-free-model/deepseek-flash'])
})

test('метаданные сессии показывают только имя папки', () => {
  assert.equal(
    helpers.sessionMeta({ folder: 'secret-project', modelNames: ['deepseek-flash'] }),
    'secret-project · deepseek-flash',
  )
  assert.equal(
    helpers.sessionMeta({ cwd: 'C:\\Users\\Ivan\\secret-project', modelNames: [] }),
    'secret-project',
  )
})

test('резервный курс явно помечен и не имеет даты ЦБ', () => {
  assert.equal(
    helpers.rateSummary({ usdRub: 83.3603, date: '', live: false, fetchedAt: null }),
    'Курс ЦБ: 83,3603 ₽/$ (резервный, с cbr.ru не получен)',
  )
  assert.equal(
    helpers.rateSummary({ usdRub: 83.3603, date: '16.12.2026', live: true, fetchedAt: 1 }),
    'Курс ЦБ: 83,3603 ₽/$ на 16.12.2026',
  )
})

test('предупреждение о пропущенных значениях usage содержит количество', () => {
  const message = helpers.text('skippedUsageNotice', { count: 2 })
  assert.ok(message.includes('usage'))
  assert.ok(message.includes('2'))
})

test('фильтрация сессий по поиску и периоду', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const rows = [
    {
      id: 'a',
      title: 'Alpha',
      folder: 'work',
      modelNames: ['deepseek-flash'],
      lastActiveAt: Date.UTC(2026, 11, 20, 10, 0, 0),
      createdAt: Date.UTC(2026, 11, 1, 10, 0, 0),
    },
    {
      id: 'b',
      title: 'Beta',
      folder: 'personal',
      modelNames: ['deepseek-v4-pro'],
      lastActiveAt: Date.UTC(2026, 11, 1, 10, 0, 0),
      createdAt: Date.UTC(2026, 11, 1, 10, 0, 0),
    },
    {
      id: 'c',
      title: 'Today',
      folder: 'work',
      modelNames: ['deepseek-flash'],
      lastActiveAt: Date.UTC(2026, 11, 23, 5, 0, 0),
      createdAt: Date.UTC(2026, 11, 23, 5, 0, 0),
    },
  ]
  assert.deepEqual(
    helpers.filterRows(rows, { query: 'personal', period: 'all', now, timeZone: 'UTC' }).map((r) => r.id),
    ['b'],
  )
  assert.deepEqual(
    helpers.filterRows(rows, { query: 'deepseek-v4', period: 'all', now, timeZone: 'UTC' }).map((r) => r.id),
    ['b'],
  )
  assert.deepEqual(
    helpers.filterRows(rows, { query: '', period: '7d', now, timeZone: 'UTC' }).map((r) => r.id),
    ['a', 'c'],
  )
  assert.deepEqual(
    helpers.filterRows(rows, { query: '', period: 'today', now, timeZone: 'UTC' }).map((r) => r.id),
    ['c'],
  )
})

test('сортировка сессий по числовым полям и дате', () => {
  const rows = [
    { id: 'a', title: 'A', input: 5, lastActiveAt: 10 },
    { id: 'b', title: 'B', input: 20, lastActiveAt: 30 },
    { id: 'c', title: 'C', input: 10, lastActiveAt: 20 },
  ]
  assert.deepEqual(
    helpers.sortRows(rows, 'input', 'asc', PRICING, 100).map((r) => r.id),
    ['a', 'c', 'b'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'date', 'desc', PRICING, 100).map((r) => r.id),
    ['b', 'c', 'a'],
  )
})

test('сводка по моделям считает стоимость пика и непика', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const rows = [
    {
      models: {
        'deepseek-flash': {
          peak: { ...zero, input: 1000000 },
          offPeak: { ...zero },
        },
      },
    },
    {
      models: {
        'deepseek-flash': {
          peak: { ...zero },
          offPeak: { ...zero, input: 500000 },
        },
      },
    },
  ]
  const summary = helpers.modelSummary(rows, PRICING, 100)
  assert.equal(summary.length, 1)
  assert.equal(summary[0].label, 'deepseek-flash')
  assert.equal(summary[0].input, 1500000)
  assert.equal(summary[0].peakCost, 30)
  assert.equal(summary[0].offPeakCost, 7.5)
  assert.equal(summary[0].cost, 37.5)
})

test('CSV экранирует запятые, кавычки и переносы', () => {
  const ts = Date.UTC(2026, 11, 20, 10, 0, 0)
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const row = {
    id: 'x',
    title: 'A, "B"',
    folder: 'dir',
    modelNames: ['deepseek-flash'],
    createdAt: ts,
    lastActiveAt: ts,
    input: 5,
    cacheRead: 2,
    cacheWrite: 0,
    output: 3,
    requests: 1,
    toolCalls: 2,
    models: {
      'deepseek-flash': {
        peak: { ...zero, input: 5, output: 3 },
        offPeak: { ...zero },
      },
    },
  }
  const csv = helpers.buildCsv([row], PRICING, 100)
  assert.equal(csv.charCodeAt(0), 0xFEFF)
  assert.ok(csv.slice(1).startsWith('Сессия;'))
  assert.ok(csv.includes('"A, ""B"""'))
  assert.ok(csv.includes(';5;2;0;3;1;2;0,0005'))
  assert.ok(csv.endsWith('\r\n'))
})

test('бейдж допущения выбирается только для исторических групп в данных', () => {
  const historicalRow = {
    models: {
      'deepseek-v4-flash@2026-08-16': {
        peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 },
        offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
      'deepseek-v4-flash': {
        peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 },
        offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    },
  }
  const currentRow = {
    models: {
      'deepseek-v4-flash': {
        peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 },
        offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    },
  }
  assert.equal(helpers.rowHasHistorical(historicalRow), true)
  assert.equal(helpers.rowHasHistorical(currentRow), false)
  assert.deepEqual(
    Array.from(helpers.collectHistoricalKeys([historicalRow, currentRow])),
    ['deepseek-v4-flash@2026-08-16'],
  )
})

test('исторический ключ не выбирается нечётким поиском без @', () => {
  const models = {
    'deepseek-v4-flash@2026-08-16': {
      cacheHit: { peak: 0.014, offPeak: 0.007 },
      cacheMiss: { peak: 0.44, offPeak: 0.22 },
      output: { peak: 1.32, offPeak: 0.66 },
    },
    'deepseek-v4-pro': PRICING.models['deepseek-v4-pro'],
  }
  assert.equal(helpers.findModelPricing('deepseek-v4-flash-0731@2026-08-16', models), null)
  assert.equal(helpers.findModelPricing('deepseek-chat@2026-08-16', models), null)
  assert.equal(helpers.findModelPricing('deepseek-flash', models), null)
  assert.equal(helpers.findModelPricing('deepseek-v4-flash-0731', models), null)
})

test('модель другого провайдера не тарифицируется и попадает в missing', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const groups = {
    'other::deepseek-v4-flash': {
      peak: { ...zero, input: 1000000 },
      offPeak: zero,
    },
  }
  const cost = helpers.costOfUsage(groups, PRICING, 100)
  assert.equal(cost.rub, 0)
  assert.deepEqual(cost.missing, ['other/deepseek-v4-flash'])
})

test('сообщение о троттлинге содержит секунды', () => {
  const message = helpers.text('throttledNotice', { seconds: 5 })
  assert.ok(message.includes('повторное обновление возможно через 5 с'))
})

test('CSV-ячейки с формулами предваряются апострофом', () => {
  for (const value of ['=SUM(A1)', '+1+1', '-1', '@cmd', '\ttext']) {
    assert.equal(helpers.csvCell(value), "'" + value, value)
  }
  assert.equal(helpers.csvCell('\rtext'), '"' + "'" + '\rtext' + '"')
  assert.equal(helpers.csvCell('\n=SUM(A1)'), '"' + "'" + '\n=SUM(A1)' + '"')
  assert.equal(helpers.csvCell('\r=SUM(A1)'), '"' + "'" + '\r=SUM(A1)' + '"')
  assert.equal(helpers.csvCell('\t=SUM(A1)'), "'" + '\t=SUM(A1)')
  assert.equal(helpers.csvCell('   =SUM(A1)'), "'" + '   =SUM(A1)')
  assert.equal(helpers.csvCell('обычный текст'), 'обычный текст')
  assert.equal(helpers.csvCell('  обычный текст'), '  обычный текст')
  assert.equal(helpers.csvCell('a"b'), '"a""b"')
})

test('видимый CSV учитывает поиск, период и сортировку', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const row = (id, title, daysAgo) => ({
    id,
    title,
    folder: 'work',
    modelNames: ['deepseek-flash'],
    lastActiveAt: now - daysAgo * 24 * 60 * 60 * 1000,
    createdAt: now - 10 * 24 * 60 * 60 * 1000,
    models: {},
  })
  const rows = [row('a', 'Alpha', 0), row('b', 'Beta', 1), row('c', 'Gamma', 10)]
  const all = helpers.buildVisibleCsv(
    rows,
    { query: '', period: 'all', now, timeZone: 'UTC', sortKey: 'session', sortDir: 'asc' },
    PRICING,
    100,
  )
  assert.deepEqual(
    all.trim().split(/\r?\n/).slice(1).map((line) => line.split(';')[0]),
    ['Alpha', 'Beta', 'Gamma'],
  )
  const filtered = helpers.buildVisibleCsv(
    rows,
    { query: 'Beta', period: '7d', now, timeZone: 'UTC', sortKey: 'date', sortDir: 'desc' },
    PRICING,
    100,
  )
  assert.deepEqual(
    filtered.trim().split(/\r?\n/).slice(1).map((line) => line.split(';')[0]),
    ['Beta'],
  )
  assert.equal(helpers.text('exportCsvCount', { count: 2 }), 'Скачать CSV (2 строк)')
})

test('период применяется к сводке по моделям и подписан в её заголовке', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const makeRow = (id, daysAgo, input) => ({
    id,
    title: id,
    lastActiveAt: now - daysAgo * 24 * 60 * 60 * 1000,
    createdAt: now - 20 * 24 * 60 * 60 * 1000,
    models: {
      'deepseek-flash': {
        peak: { ...zero, input },
        offPeak: { ...zero },
      },
    },
  })
  const rows = [makeRow('recent', 1, 1000000), makeRow('old', 10, 500000)]
  const recent = helpers.modelSummaryForPeriod(
    rows,
    { query: '', period: '7d', now, timeZone: 'UTC' },
    PRICING,
    100,
  )
  assert.equal(recent.length, 1)
  assert.equal(recent[0].input, 1000000)
  assert.equal(helpers.periodSummaryLabel('7d'), 'сессии с активностью за 7 дней')
  assert.equal(helpers.periodSummaryLabel('30d'), 'сессии с активностью за 30 дней')
  assert.equal(helpers.periodSummaryLabel('all'), 'за всё время')
})

test('колонки пик и непик в сводке подписаны в рублях', () => {
  assert.equal(helpers.text('peakRub'), 'Пик, ₽')
  assert.equal(helpers.text('offPeakRub'), 'Непик, ₽')
})

test('предупреждение об ошибке источников различает кэш и резервные данные', () => {
  assert.equal(helpers.sourceFailureText({}, {}), '')

  const cachedPricing = helpers.sourceFailureText(
    { error: 'сеть недоступна', fetchedAt: 123 },
    {},
  )
  assert.ok(cachedPricing.includes('тарифы DeepSeek'))
  assert.ok(cachedPricing.includes('последние данные'))
  assert.equal(cachedPricing.includes('встроенные значения'), false)

  const fallbackRate = helpers.sourceFailureText(
    {},
    { error: 'сеть недоступна', fetchedAt: 0 },
  )
  assert.ok(fallbackRate.includes('курс ЦБ'))
  assert.ok(fallbackRate.includes('встроенные значения'))
  assert.equal(fallbackRate.includes('невозможно'), false)

  const mixed = helpers.sourceFailureText(
    { error: 'сеть недоступна', fetchedAt: 123 },
    { error: 'сеть недоступна', fetchedAt: 0 },
  )
  assert.ok(mixed.includes('тарифы DeepSeek') && mixed.includes('последние данные'))
  assert.ok(mixed.includes('курс ЦБ') && mixed.includes('встроенные значения'))
})

test('нераспознанное расписание пиковых часов явно помечается', () => {
  assert.equal(
    helpers.scheduleFallbackText({ peakWindowsConfirmed: true, peakWeekdaysConfirmed: true }),
    '',
  )
  const warning = helpers.scheduleFallbackText({
    peakWindowsConfirmed: false,
    peakWeekdaysConfirmed: true,
  })
  assert.ok(warning.includes('Расписание пиковых часов'))
  assert.ok(warning.includes('встроенные'))
  const holidayWarning = helpers.scheduleFallbackText({
    peakWindowsConfirmed: true,
    peakWeekdaysConfirmed: true,
    peakHolidaysConfirmed: false,
  })
  assert.ok(holidayWarning.includes('праздничных дней'))
  assert.ok(holidayWarning.includes('календарь КНР'))
})

test('служебные имена моделей не читают унаследованные свойства', () => {
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assert.equal(helpers.findModelPricing(name, {}), null, name)
  }
  const groups = {
    constructor: {
      peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 },
      offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  }
  const cost = helpers.costOfUsage(groups, { models: {} }, 100)
  assert.equal(cost.rub, 0)
  assert.ok(cost.missing.includes('constructor'))
})

test('нулевое и невалидное время не показывается как 1970 год', () => {
  for (const value of [0, undefined, null, NaN, -1, 1e21]) {
    assert.equal(helpers.formatDay(value, 'UTC'), '—')
    assert.equal(helpers.formatClock(value, 'UTC'), '')
  }
})

test('CSV не падает на дате вне диапазона и использует пояс сервера', () => {
  const ts = Date.UTC(2026, 11, 16, 10, 0, 0)
  const row = {
    id: 'date',
    title: 'Date',
    folder: '',
    modelNames: ['deepseek-flash'],
    createdAt: ts,
    lastActiveAt: ts,
    models: {},
  }
  const csv = helpers.buildCsv([row], PRICING, 100, 'Europe/Moscow')
  assert.ok(csv.includes('16.12.2026 13:00'))
  assert.equal(csv.includes('T10:00:00.000Z'), false)
  const invalid = helpers.buildCsv([{ ...row, createdAt: 1e21, lastActiveAt: 1e21 }], PRICING, 100, 'UTC')
  assert.equal(invalid.includes('1970'), false)
})

test('CSV выводит даты ДД.ММ.ГГГГ ЧЧ:ММ по поясу сервера, пустые и некорректные — пустой ячейкой', () => {
  const row = {
    id: 'csv-date',
    title: 'CSV date',
    folder: '',
    modelNames: ['deepseek-flash'],
    createdAt: Date.UTC(2026, 11, 23, 8, 9),
    lastActiveAt: Date.UTC(2026, 11, 23, 8, 9),
    models: {},
  }
  const columnsFor = (value, timeZone = 'Europe/Moscow') =>
    helpers.buildCsv([value], PRICING, 100, timeZone)
      .slice(1)
      .trimEnd()
      .split('\r\n')[1]
      .split(';')

  const ordinary = columnsFor(row)
  assert.equal(ordinary[3], '23.12.2026 11:09')
  assert.equal(ordinary[4], '23.12.2026 11:09')

  const rolledOver = columnsFor({
    ...row,
    createdAt: Date.UTC(2026, 11, 23, 22, 30),
    lastActiveAt: Date.UTC(2026, 11, 23, 22, 30),
  })
  assert.equal(rolledOver[3], '24.12.2026 01:30')
  assert.equal(rolledOver[4], '24.12.2026 01:30')

  const missing = columnsFor({ ...row, createdAt: undefined, lastActiveAt: null })
  assert.equal(missing[3], '')
  assert.equal(missing[4], '')

  const invalid = columnsFor({ ...row, createdAt: 'not-a-date', lastActiveAt: 1e21 })
  assert.equal(invalid[3], '')
  assert.equal(invalid[4], '')
})

test('CSV сохраняет частичную стоимость и явно помечает ошибки', () => {
  const ts = Date.UTC(2026, 11, 20, 10, 0, 0)
  const peak = { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 }
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const partial = {
    id: 'partial',
    title: 'Partial',
    folder: '',
    modelNames: ['deepseek-flash'],
    createdAt: ts,
    lastActiveAt: ts,
    input: 1000000,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 1,
    toolCalls: 0,
    models: {
      'deepseek-flash': { peak, offPeak: zero },
      constructor: { peak: { ...zero, input: 1 }, offPeak: zero },
    },
  }
  const partialColumns = helpers
    .buildCsv([partial], PRICING, 100, 'UTC')
    .slice(1)
    .trim()
    .split('\r\n')[1]
    .split(';')
  assert.equal(partialColumns[11], '30,0000')
  assert.equal(partialColumns[12], 'ok')
  assert.equal(partialColumns[13], 'да')

  const failed = { ...partial, id: 'failed', error: 'не удалось прочитать журнал сессии', input: 5, requests: 2 }
  const failedColumns = helpers
    .buildCsv([failed], PRICING, 100, 'UTC')
    .slice(1)
    .trim()
    .split('\r\n')[1]
    .split(';')
  assert.deepEqual(failedColumns.slice(5, 11), ['—', '—', '—', '—', '—', '—'])
  assert.equal(failedColumns[11], '')
  assert.equal(failedColumns[12], 'ошибка')
  assert.equal(failedColumns[13], '—')
})

test('нулевой курс даёт предупреждение вместо нулевой стоимости', () => {
  const groups = {
    'deepseek-flash': {
      peak: { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 },
      offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    },
  }
  const cost = helpers.costOfUsage(groups, PRICING, 0)
  assert.equal(cost.rub, 0)
  assert.deepEqual(cost.missing, [])
  assert.equal(cost.rateMissing, true)
  assert.equal(helpers.formatEstimate(cost), '—*')
  const warning = helpers.costWarning(cost)
  assert.ok(warning.includes('курса ЦБ'))
  assert.equal(warning.includes('для моделей'), false)
  const summary = helpers.modelSummary([{ models: groups }], PRICING, 0)
  assert.equal(summary[0].rateMissing, true)
  assert.equal(summary[0].peakRateMissing, true)
  assert.equal(summary[0].offPeakRateMissing, false)
  const columns = helpers
    .buildCsv([{ id: 'zero-rate', title: 'Zero', folder: '', modelNames: [], createdAt: 0, models: groups }], PRICING, 0, 'UTC')
    .slice(1)
    .trim()
    .split('\r\n')[1]
    .split(';')
  assert.equal(columns[11], '')
  assert.equal(columns[13], 'да')
})

test('название модели «курс ЦБ» не путается с отсутствующим курсом', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const groups = {
    'курс ЦБ': {
      peak: { ...zero, input: 1000000 },
      offPeak: zero,
    },
  }
  const cost = helpers.costOfUsage(groups, PRICING, 100)
  assert.equal(cost.rateMissing, false)
  assert.deepEqual(cost.missing, ['курс ЦБ'])
  const warning = helpers.costWarning(cost)
  assert.ok(warning.includes('для моделей курс ЦБ'))
  assert.equal(warning.includes('нет курса ЦБ'), false)
})

test('CSV-стоимость содержит только число или пустую ячейку, без звёздочки', () => {
  const ts = Date.UTC(2026, 11, 20, 10, 0, 0)
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const full = { 'deepseek-flash': { peak: { ...zero, input: 1000000 }, offPeak: zero } }
  const partial = {
    'deepseek-flash': { peak: { ...zero, input: 1000000 }, offPeak: zero },
    'unknown-model': { peak: { ...zero, input: 1 }, offPeak: zero },
  }
  const unknown = { 'unknown-model': { peak: { ...zero, input: 1 }, offPeak: zero } }
  const row = (id, extra = {}) => ({
    id,
    title: id,
    folder: '',
    modelNames: ['deepseek-flash'],
    createdAt: ts,
    lastActiveAt: ts,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    toolCalls: 0,
    models: {},
    ...extra,
  })
  const csv = helpers.buildCsv(
    [
      row('full', { models: full }),
      row('partial', { models: partial }),
      row('unknown', { models: unknown }),
      row('failed', { models: full, error: 'не удалось прочитать журнал сессии' }),
      row('zero', { models: { 'deepseek-flash': { peak: zero, offPeak: zero } } }),
    ],
    PRICING,
    100,
    'UTC',
  )
  const lines = csv.slice(1).trimEnd().split('\r\n').slice(1)
  const columns = lines.map((line) => line.split(';'))
  const costs = columns.map((values) => values[11])
  for (const cost of costs) {
    assert.ok(cost === '' || /^\d+,\d{4}$/.test(cost), `неожиданное значение стоимости: ${cost}`)
  }
  assert.deepEqual(costs, ['30,0000', '30,0000', '', '', '0,0000'])
  assert.equal(columns[1][13], 'да')
  assert.equal(columns[2][13], 'да')
  assert.equal(columns[3][13], '—')
})

test('CSV отмечает пропущенный usage и историческое допущение', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const row = {
    id: 'partial-usage',
    title: 'Partial usage',
    folder: '',
    modelNames: [],
    createdAt: 0,
    lastActiveAt: 0,
    input: 5,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 1,
    toolCalls: 0,
    skippedUsage: 4,
    models: { 'deepseek-flash': { peak: { ...zero, input: 5 }, offPeak: zero } },
  }
  const columns = helpers
    .buildCsv([row], PRICING, 100, 'UTC')
    .slice(1)
    .trim()
    .split('\r\n')[1]
    .split(';')
  assert.equal(columns[12], 'частично')
  assert.equal(columns[13], 'да')
  assert.equal(columns[14], '4')
  assert.equal(columns[15], 'нет')

  const historical = { ...row, id: 'historical', skippedUsage: 0, models: { 'deepseek-v4-flash@2026-08-16': { peak: { ...zero, input: 5 }, offPeak: zero } } }
  const historicalColumns = helpers
    .buildCsv([historical], PRICING, 100, 'UTC')
    .slice(1)
    .trim()
    .split('\r\n')[1]
    .split(';')
  assert.equal(historicalColumns[15], 'да')
  assert.equal(helpers.rowHasAssumption(historical, PRICING), true)
})

test('пиковые и непиковые колонки сводки показывают неизвестную стоимость как —*', () => {
  const row = {
    models: {
      'unknown-model': {
        peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 },
        offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      },
    },
  }
  const summary = helpers.modelSummary([row], PRICING, 100)
  assert.equal(summary[0].cost, 0)
  assert.ok(summary[0].missing.includes('unknown-model'))
  assert.ok(summary[0].peakMissing.includes('unknown-model'))
  assert.ok(summary[0].offPeakMissing.length === 0)
  assert.equal(helpers.formatEstimate({ rub: summary[0].peakCost, missing: summary[0].peakMissing }), '—*')
})

test('бейдж допущения не зависит от фильтра строк', () => {
  assert.equal(helpers.isAssumptionPrice('historical', { assumption: true }, new Set()), true)
  assert.equal(helpers.isAssumptionPrice('historical', {}, new Set(['historical'])), true)
  assert.equal(helpers.isAssumptionPrice('current', {}, new Set()), false)
})

test('предвычисленная сортировка сохраняет порядок для всех ключей и при равенстве', () => {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const row = (id, input, title, output = 0, requests = 0, tools = 0) => ({
    id,
    title,
    input,
    output,
    requests,
    toolCalls: tools,
    lastActiveAt: { a: 10, b: 30, c: 20 }[id],
    models: {
      'deepseek-flash': {
        peak: { ...zero, input, output },
        offPeak: zero,
      },
    },
  })
  const rows = [
    row('a', 1000000, 'Zulu', 0, 2, 1),
    row('b', 2000000, 'Alpha', 5, 4, 3),
    row('c', 1000000, 'Mike', 1, 1, 2),
  ]

  assert.deepEqual(
    helpers.sortRows(rows, 'cost', 'desc', PRICING, 100).map((item) => item.id),
    ['b', 'c', 'a'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'cost', 'asc', PRICING, 100).map((item) => item.id),
    ['a', 'c', 'b'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'output', 'desc', PRICING, 100).map((item) => item.id),
    ['b', 'c', 'a'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'requests', 'asc', PRICING, 100).map((item) => item.id),
    ['c', 'a', 'b'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'tools', 'desc', PRICING, 100).map((item) => item.id),
    ['b', 'c', 'a'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'session', 'asc', PRICING, 100).map((item) => item.id),
    ['b', 'c', 'a'],
  )
  assert.deepEqual(
    helpers.sortRows(rows, 'date', 'asc', PRICING, 100).map((item) => item.id),
    ['a', 'c', 'b'],
  )
  assert.deepEqual(
    helpers.sortRows(
      [row('first-tie', 1000000, 'First'), row('second-tie', 1000000, 'Second')],
      'cost',
      'asc',
      PRICING,
      100,
    ).map((item) => item.id),
    ['first-tie', 'second-tie'],
  )
  assert.deepEqual(rows.map((item) => item.id), ['a', 'b', 'c'])
})

test('фильтр применяет период и поиск как пересечение условий', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const day = 24 * 60 * 60 * 1000
  const rows = [
    { id: 'old-needle', title: 'needle old', lastActiveAt: now - 8 * day },
    { id: 'new-other', title: 'other new', lastActiveAt: now - day },
    { id: 'new-needle', title: 'Needle new', lastActiveAt: now - 2 * day },
  ]
  assert.deepEqual(
    helpers.filterRows(rows, { query: 'needle', period: '7d', now, timeZone: 'UTC' }).map((item) => item.id),
    ['new-needle'],
  )
  assert.deepEqual(
    helpers.filterRows(rows, { query: 'needle', period: 'all', now, timeZone: 'UTC' }).map((item) => item.id),
    ['old-needle', 'new-needle'],
  )
})

test('сессии без заголовка различаются по ID после удаления префикса session-', () => {
  const first = {
    id: 'session-aaaa1111-rest',
    title: '',
    folder: '',
    modelNames: [],
    createdAt: 1,
    lastActiveAt: 1,
    models: {},
  }
  const second = {
    id: 'session-bbbb2222-rest',
    title: '',
    folder: '',
    modelNames: [],
    createdAt: 1,
    lastActiveAt: 1,
    models: {},
  }
  const titleColumn = (row) =>
    helpers.buildCsv([row], PRICING, 100, 'UTC')
      .slice(1)
      .trimEnd()
      .split('\r\n')[1]
      .split(';')[0]
  assert.equal(titleColumn(first), 'aaaa1111')
  assert.equal(titleColumn(second), 'bbbb2222')
  assert.notEqual(titleColumn(first), titleColumn(second))

  assert.equal(titleColumn({ id: 'plain-1234xyz' }), 'plain-12')
  assert.equal(
    titleColumn({ id: 'session-aaaa1111', title: '  Мой заголовок  ' }),
    'Мой заголовок',
  )

  assert.deepEqual(
    helpers.filterRows([first, second], { query: 'aaaa1111', period: 'all', now: 2, timeZone: 'UTC' }).map((row) => row.id),
    [first.id],
  )
  assert.deepEqual(
    helpers.filterRows([first, second], { query: 'bbbb2222', period: 'all', now: 2, timeZone: 'UTC' }).map((row) => row.id),
    [second.id],
  )
  const csv = helpers.buildCsv([first, second], PRICING, 100, 'UTC')
  assert.ok(csv.includes('\r\naaaa1111;'))
  assert.ok(csv.includes('\r\nbbbb2222;'))
})

test('сводка по уже отфильтрованным строкам совпадает с modelSummaryForPeriod', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0)
  const day = 24 * 60 * 60 * 1000
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const rows = [
    {
      id: 'old', title: 'other', lastActiveAt: now - 10 * day,
      models: { 'deepseek-flash': { peak: { ...zero, input: 1000000 }, offPeak: zero } },
    },
    {
      id: 'recent', title: 'needle', lastActiveAt: now - day,
      models: { 'deepseek-flash': { peak: { ...zero, input: 500000 }, offPeak: zero } },
    },
  ]
  const options = { query: 'needle', period: '7d', now, timeZone: 'UTC' }
  assert.deepEqual(
    helpers.modelSummary(helpers.filterRows(rows, options), PRICING, 100),
    helpers.modelSummaryForPeriod(rows, options, PRICING, 100),
  )
})

function createHookHarness(renderHook) {
  const slots = []
  let hookIndex = 0
  let pendingEffects = []
  let result
  let renderScheduled = false
  let mounted = true

  function depsChanged(previous, next) {
    if (!previous || !next) return true
    if (previous.length !== next.length) return true
    for (let index = 0; index < previous.length; index += 1) {
      if (!Object.is(previous[index], next[index])) return true
    }
    return false
  }

  function scheduleRender() {
    if (!mounted || renderScheduled) return
    renderScheduled = true
    setImmediate(() => {
      renderScheduled = false
      if (mounted) render()
    })
  }

  function render() {
    hookIndex = 0
    pendingEffects = []
    result = renderHook()
    const effects = pendingEffects
    pendingEffects = []
    for (const effect of effects) {
      if (typeof effect.previousCleanup === 'function') effect.previousCleanup()
      const cleanup = effect.fn()
      slots[effect.index] = { kind: 'effect', deps: effect.deps, cleanup }
    }
  }

  ReactStub.useState = (initial) => {
    const index = hookIndex
    hookIndex += 1
    if (!slots[index]) {
      slots[index] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
    }
    return [
      slots[index].value,
      (updater) => {
        if (!mounted) return
        const previous = slots[index].value
        const next = typeof updater === 'function' ? updater(previous) : updater
        if (Object.is(next, previous)) return
        slots[index].value = next
        scheduleRender()
      },
    ]
  }

  ReactStub.useRef = (initial) => {
    const index = hookIndex
    hookIndex += 1
    if (!slots[index]) slots[index] = { kind: 'ref', current: initial }
    return slots[index]
  }

  ReactStub.useCallback = (fn, deps) => {
    const index = hookIndex
    hookIndex += 1
    const previous = slots[index]
    if (!previous || depsChanged(previous.deps, deps)) slots[index] = { kind: 'callback', fn, deps }
    return slots[index].fn
  }

  ReactStub.useEffect = (fn, deps) => {
    const index = hookIndex
    hookIndex += 1
    const previous = slots[index]
    if (!previous || depsChanged(previous.deps, deps)) {
      pendingEffects.push({
        index,
        fn,
        deps,
        previousCleanup: previous && previous.cleanup,
      })
    }
  }

  render()

  return {
    get result() {
      return result
    },
    unmount() {
      mounted = false
      for (const slot of slots) {
        if (slot && typeof slot.cleanup === 'function') slot.cleanup()
      }
    },
  }
}

async function flushRenders() {
  for (let index = 0; index < 20; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

function deadlinePayload(deadlineExceeded) {
  return {
    sessions: [],
    deadlineExceeded,
    generatedAt: 1,
    pricing: { models: {} },
    rate: {},
    timezone: 'UTC',
  }
}

test('клиент дочитывает сессии после deadlineExceeded не более трёх раз подряд', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  const originalHooks = {
    useState: ReactStub.useState,
    useEffect: ReactStub.useEffect,
    useRef: ReactStub.useRef,
    useCallback: ReactStub.useCallback,
  }
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return { ok: true, async json() { return deadlinePayload(true) } }
  }
  try {
    const hook = createHookHarness(() => helpers.useStats())
    try {
      await flushRenders()
      assert.equal(calls, 1)
      assert.equal(hook.result.state.data.deadlineExceeded, true)
      assert.equal(helpers.text('deadlineNotice'), 'Собраны не все сессии, дочитываем…')
      assert.equal(
        helpers.deadlineNoticeText(hook.result.state.data, [], hook.result.deadlineExhausted),
        'Собраны не все сессии, дочитываем…',
      )
      for (let retry = 1; retry <= 3; retry += 1) {
        t.mock.timers.tick(3000)
        await flushRenders()
        assert.equal(calls, 1 + retry)
      }
      t.mock.timers.tick(3000)
      await flushRenders()
      assert.equal(calls, 4)
      assert.equal(hook.result.state.data.deadlineExceeded, true)
      assert.equal(hook.result.deadlineExhausted, true)
      assert.equal(
        helpers.deadlineNoticeText(hook.result.state.data, [], hook.result.deadlineExhausted),
        'Собраны не все сессии. Нажмите «Обновить», чтобы дочитать',
      )
    } finally {
      hook.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    Object.assign(ReactStub, originalHooks)
  }
})

test('смена запроса отменяет таймер повторного дочитывания', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  const originalHooks = {
    useState: ReactStub.useState,
    useEffect: ReactStub.useEffect,
    useRef: ReactStub.useRef,
    useCallback: ReactStub.useCallback,
  }
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    const deadlineExceeded = calls === 1
    return { ok: true, async json() { return deadlinePayload(deadlineExceeded) } }
  }
  try {
    const hook = createHookHarness(() => helpers.useStats())
    try {
      await flushRenders()
      assert.equal(calls, 1)
      assert.equal(hook.result.state.data.deadlineExceeded, true)
      hook.result.refreshData()
      await flushRenders()
      assert.equal(calls, 2)
      assert.equal(hook.result.state.data.deadlineExceeded, false)
      t.mock.timers.tick(3000)
      await flushRenders()
      assert.equal(calls, 2, 'отменённый таймер не должен запускать ещё один запрос')
    } finally {
      hook.unmount()
    }
  } finally {
    globalThis.fetch = originalFetch
    Object.assign(ReactStub, originalHooks)
  }
})

test('при stale-строках показывается предупреждение о прошлом чтении', () => {
  const stalePayload = { sessions: [{ stale: true }], deadlineExceeded: true }
  assert.equal(
    helpers.deadlineNoticeText(stalePayload, stalePayload.sessions),
    'Часть данных из прошлого чтения, обновляем…',
  )
  assert.equal(
    helpers.deadlineNoticeText({ sessions: [], deadlineExceeded: true }, []),
    'Собраны не все сессии, дочитываем…',
  )
  assert.equal(
    helpers.deadlineNoticeText(stalePayload, stalePayload.sessions, true),
    'Собраны не все сессии. Нажмите «Обновить», чтобы дочитать',
  )
  assert.equal(helpers.deadlineNoticeText({ sessions: [] }, []), '')
})
