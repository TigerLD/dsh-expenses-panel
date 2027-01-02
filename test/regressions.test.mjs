import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { apply, TimeoutError } from '../index.js'
import { checkHolidaysFreshness, holidaysExpireSoon, tariffHistoryFor } from '../session-utils.js'
import {
  PRICING_URL,
  RATE_URL,
  RATE_TTL_MS,
  SESSION_READ_TIMEOUT_MS,
  TITLE_ERROR_TTL_MS,
  COLLECT_DEADLINE_MS,
  TARIFF_HISTORY,
} from '../constants.js'

const SAMPLE_PRICING = `| MODEL | MODEL | MODEL | deepseek-flash(1) | deepseek-v4-pro |
| --- | --- | --- | --- | --- |
| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | OFF-PEAK | $0.003 | $0.022 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE HIT) | PEAK | $0.006 | $0.044 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | OFF-PEAK | $0.15 | $0.66 |
| PRICING(2) | 1M INPUT TOKENS / (CACHE MISS) | PEAK | $0.3 | $1.32 |
| PRICING(2) | 1M OUTPUT TOKENS | OFF-PEAK | $0.6 | $1.98 |
| PRICING(2) | 1M OUTPUT TOKENS | PEAK | $1.2 | $3.96 |

Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.
`

const SAMPLE_CBR = '<ValCurs Date="16.12.2026"><Valute ID="R01235"><CharCode>USD</CharCode><Nominal>1</Nominal><Value>83,3603</Value></Valute></ValCurs>'

function createFetchStub(overrides = {}) {
  const state = {
    calls: 0,
    fail: false,
    pricing: overrides.pricing === undefined ? SAMPLE_PRICING : overrides.pricing,
    cbr: overrides.cbr === undefined ? SAMPLE_CBR : overrides.cbr,
  }

  async function fetchImpl(url) {
    state.calls += 1
    if (state.fail) throw new Error('сеть недоступна')
    const text = url === PRICING_URL ? state.pricing : url === RATE_URL ? state.cbr : null
    if (text == null) throw new Error('неожиданный адрес: ' + url)
    const bytes = new TextEncoder().encode(text)
    return {
      ok: true,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(bytes.byteLength) : null) },
      async arrayBuffer() {
        return bytes
      },
    }
  }

  return { state, fetchImpl }
}

function createHarness({ records, readSession, listSessions, readTitleSnapshots }) {
  const routes = []
  const readCalls = []
  const titleCalls = []
  const warnings = []
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    sessionQuery: {
      async listSessions(signal) {
        return listSessions ? listSessions(signal) : records
      },
      async readTitleSnapshots(ids, signal) {
        titleCalls.push(...ids)
        if (readTitleSnapshots) return readTitleSnapshots(ids, signal)
        return ids.map((id) => ({
          sessionId: id,
          status: 'fulfilled',
          value: { title: { title: 'Сессия ' + id } },
        }))
      },
      async readSession(id) {
        readCalls.push(id)
        return readSession(id)
      },
    },
  }
  apply(ctx)
  assert.equal(routes.length, 1)

  function call(method, url) {
    return new Promise((resolve) => {
      const res = {
        writeHead(status, headers) {
          this.status = status
          this.headers = headers
        },
        end(body) {
          resolve({ status: this.status, headers: this.headers, body })
        },
      }
      routes[0].handler({ method, url }, res)
    })
  }

  async function get(url) {
    const response = await call('GET', url)
    return { response, payload: response.body ? JSON.parse(response.body) : null }
  }

  return { call, get, readCalls, titleCalls, warnings, routes }
}

async function withFetch(fetchImpl, work) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    return await work()
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('исторические события до введения пик/непик не тарифицируются', async () => {
  const historicalTime = Date.UTC(2026, 7, 1, 2, 0, 0) // 01.08.2026 02:00 UTC
  const { state, fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [{ header: { id: 'h1', createdAt: historicalTime, cwd: 'C:\\work\\app' }, live: false }],
    readSession: () => ({
      session: { id: 'h1', createdAt: historicalTime },
      events: [
        {
          type: 'assistant/message',
          time: historicalTime,
          data: {
            message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
            usage: { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 },
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(state.calls, 2)
    const row = payload.sessions.find((item) => item.id === 'h1')
    assert.equal(row.input, 1000)
    assert.equal(row.output, 100)
    assert.equal(row.modelNames.includes('deepseek-flash'), true)
    assert.equal(row.models['deepseek-flash'], undefined, 'историческая модель не должна получать текущий тариф')
    assert.equal(row.models['before-peak-pricing'].offPeak.input, 1000)
    assert.equal(row.models['before-peak-pricing'].peak.input, 0)
  })
})

test('тарифы 16.08–10.09.2026 выбираются по периоду события', async () => {
  const offPeakTime = Date.UTC(2026, 8, 1, 5, 0, 0) // 01.09.2026 05:00 UTC — непик
  const peakTime = Date.UTC(2026, 8, 1, 2, 0, 0) // 01.09.2026 02:00 UTC — пик
  const currentTime = Date.UTC(2026, 8, 11, 2, 0, 0) // 11.09.2026 02:00 UTC — после смены цен
  const { fetchImpl } = createFetchStub()
  const usage = { inputTokens: 1000000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
  const event = (time) => ({
    type: 'assistant/message',
    time,
    data: {
      message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-v4-flash' } },
      usage,
    },
  })
  const plugin = createHarness({
    records: [{ header: { id: 'tariff-period', createdAt: offPeakTime, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'tariff-period', createdAt: offPeakTime },
      events: [event(offPeakTime), event(peakTime), event(currentTime)],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'tariff-period')
    const historical = row.models['deepseek-v4-flash@2026-08-16']
    assert.ok(historical, 'события 1.09.2026 должны попасть в исторический период')
    assert.equal(historical.offPeak.input, 1000000)
    assert.equal(historical.peak.input, 1000000)
    const current = row.models['deepseek-v4-flash']
    assert.ok(current, 'событие 11.09.2026 должно попасть в текущий период')
    assert.equal(current.peak.input, 1000000)
    assert.equal(current.offPeak.input, 0)

    const models = payload.pricing.models
    assert.equal(models['deepseek-v4-flash@2026-08-16'].cacheMiss.peak, 0.44)
    assert.equal(models['deepseek-v4-flash@2026-08-16'].cacheMiss.offPeak, 0.22)
    assert.equal(models['deepseek-v4-flash@2026-08-16'].cacheHit.peak, 0.014)
    assert.equal(models['deepseek-v4-flash@2026-08-16'].output.peak, 1.32)
    assert.equal(models['deepseek-v4-pro@2026-08-16'].cacheMiss.offPeak, 0.66)
    assert.equal(models['deepseek-v4-flash@2026-08-16'].assumption, true)
    assert.equal(models['deepseek-v4-pro@2026-08-16'].assumption, true)
    assert.equal('assumption' in models['deepseek-flash'], false)
  })
})

test('устаревший список праздников КНР попадает в предупреждение', () => {
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args) }
  checkHolidaysFreshness(logger, Date.UTC(2028, 0, 1))
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0][0]), /устарел/)

  warnings.length = 0
  checkHolidaysFreshness(logger, Date.UTC(2026, 11, 23))
  assert.equal(warnings.length, 0)

  warnings.length = 0
  checkHolidaysFreshness(logger, Date.UTC(2027, 6, 10))
  assert.equal(warnings.length, 1)
  assert.match(String(warnings[0][0]), /заканчивается/)
})

test('payload.holidaysExpireSoon предупреждает за 90 дней до конца списка', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [{ header: { id: 'holidays', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({ session: { id: 'holidays', createdAt: ts }, events: [] }),
  })

  t.mock.timers.setTime(Date.UTC(2027, 6, 1))
  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data')
    assert.equal(payload.holidaysExpireSoon, false)
    assert.equal(holidaysExpireSoon(Date.UTC(2027, 6, 1)), false)
  })

  t.mock.timers.setTime(Date.UTC(2027, 6, 10))
  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data')
    assert.equal(payload.holidaysExpireSoon, true)
    assert.equal(holidaysExpireSoon(Date.UTC(2027, 6, 10)), true)
  })
})

test('таймаут — отдельный тип ошибки, а не совпадение текста сообщения', () => {
  const fake = new Error('readSession: превышено время ожидания')
  assert.equal(fake instanceof TimeoutError, false)
  const real = new TimeoutError('readSession: превышено время ожидания')
  assert.equal(real instanceof TimeoutError, true)
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /includes\(['"]превышено время ожидания['"]\)/)
  assert.match(source, /error instanceof TimeoutError/)
})

test('tariffHistoryFor выбирает последнюю дату независимо от порядка TARIFF_HISTORY', () => {
  const original = TARIFF_HISTORY.slice()
  try {
    const earlier = Date.UTC(2026, 7, 16, 16, 0, 0)
    const later = Date.UTC(2026, 8, 1, 0, 0, 0)
    TARIFF_HISTORY.length = 0
    TARIFF_HISTORY.push(
      { effectiveFromUtc: later, models: { 'deepseek-v4-pro': {} } },
      { effectiveFromUtc: earlier, models: { 'deepseek-v4-pro': {} } },
    )
    const selected = tariffHistoryFor(Date.UTC(2026, 8, 5, 0, 0, 0))
    assert.equal(selected.effectiveFromUtc, later)
    assert.equal(tariffHistoryFor(Date.UTC(2026, 7, 1, 0, 0, 0)), null)
  } finally {
    TARIFF_HISTORY.length = 0
    TARIFF_HISTORY.push(...original)
  }
})

test('исторические тарифы в payload не разделяют вложенные объекты с TARIFF_HISTORY', async () => {
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [],
    readSession: () => ({ session: {}, events: [] }),
  })
  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const entry = TARIFF_HISTORY[0]
    const name = Object.keys(entry.models)[0]
    const key = name + '@' + new Date(entry.effectiveFromUtc).toISOString().slice(0, 10)
    assert.notEqual(payload.pricing.models[key], entry.models[name])
    for (const kind of ['cacheHit', 'cacheMiss', 'output']) {
      assert.notEqual(payload.pricing.models[key][kind], entry.models[name][kind])
    }
  })
})

test('ответ не раскрывает полный путь и parentSession', async () => {
  const fullPath = 'C:\\Users\\Ivan\\secret-project'
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [
      {
        header: { id: 'p1', createdAt: ts, cwd: fullPath, parentSession: 'parent-1' },
        live: false,
      },
    ],
    readSession: () => ({
      session: { id: 'p1', createdAt: ts, cwd: fullPath, parentSession: 'parent-1' },
      events: [],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'p1')
    assert.equal(row.folder, 'secret-project')
    assert.equal('cwd' in row, false)
    assert.equal('parentSession' in row, false)
    assert.equal(JSON.stringify(payload).includes('C:\\\\Users'), false)
  })
})

test('refresh=1 и rates=1 ограничены по частоте', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 16, 12, 0, 0))
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { state, fetchImpl } = createFetchStub()
  let reads = 0
  const plugin = createHarness({
    records: [{ header: { id: 'r1', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => {
      reads += 1
      return {
        session: { id: 'r1', createdAt: ts },
        events: [
          {
            type: 'assistant/message',
            time: ts,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
            },
          },
        ],
      }
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(first.payload.throttled, false)
    assert.equal(first.payload.retryAfterSeconds, 0)
    assert.equal(state.calls, 2)

    state.calls = 0
    const throttledRates = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(throttledRates.payload.throttled, true)
    assert.equal(throttledRates.payload.retryAfterSeconds, 30)
    assert.equal(state.calls, 0, 'rates=1 не чаще раза в 30 секунд')
    t.mock.timers.tick(30 * 1000)
    await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(state.calls, 2)
    assert.equal(reads, 1, 'обычные запросы используют законченную сессию из кеша')

    reads = 0
    const results = await Promise.all(
      Array.from({ length: 20 }, () => plugin.get('/expenses-panel/data?refresh=1')),
    )
    assert.equal(results.length, 20)
    assert.equal(reads, 1, 'одновременные refresh=1 разделяют одно чтение журнала')

    reads = 0
    const throttledRefresh = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(throttledRefresh.payload.throttled, true)
    assert.equal(throttledRefresh.payload.retryAfterSeconds, 10)
    assert.equal(reads, 0, 'повторный refresh=1 в течение 10 секунд отдаёт последний результат')
    t.mock.timers.tick(10 * 1000)
    const refreshed = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(refreshed.payload.throttled, false)
    assert.equal(reads, 1)
  })
})

test('праздничные дни КНР считаются непиковыми', async () => {
  const holidayTime = Date.UTC(2026, 9, 1, 2, 0, 0) // четверг, День образования КНР (02:00 UTC)
  const normalTime = Date.UTC(2026, 9, 8, 2, 0, 0) // четверг, уже не праздник (02:00 UTC)
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [{ header: { id: 'holiday', createdAt: holidayTime, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'holiday', createdAt: holidayTime },
      events: [
        {
          type: 'assistant/message',
          time: holidayTime,
          data: {
            message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
            usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          },
        },
        {
          type: 'assistant/message',
          time: normalTime,
          data: {
            message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
            usage: { inputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(payload.pricing.peakHolidaysApplied, true)
    const row = payload.sessions.find((item) => item.id === 'holiday')
    assert.equal(row.models['deepseek-v4-pro'].peak.input, 200)
    assert.equal(row.models['deepseek-v4-pro'].offPeak.input, 100)
  })
})

test('недавняя законченная сессия перечитывается раз в 5 минут', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 16, 12, 0, 0))
  const sessionTime = Date.UTC(2026, 11, 16, 10, 0, 0)
  const { fetchImpl } = createFetchStub()
  let reads = 0
  const plugin = createHarness({
    records: [{ header: { id: 'recent', createdAt: sessionTime, cwd: '/work/app' }, live: false }],
    readSession: () => {
      reads += 1
      const eventCount = reads === 1 ? 1 : 2
      const events = Array.from({ length: eventCount }, () => ({
        type: 'assistant/message',
        time: sessionTime,
        data: {
          message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
        },
      }))
      return { session: { id: 'recent', createdAt: sessionTime }, events }
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(reads, 1)
    assert.equal(first.payload.sessions[0].requests, 1)

    await plugin.get('/expenses-panel/data')
    assert.equal(reads, 1, 'в пределах 5 минут сессия берётся из кеша')

    t.mock.timers.tick(5 * 60 * 1000)
    const updated = await plugin.get('/expenses-panel/data')
    assert.equal(reads, 2)
    assert.equal(updated.payload.sessions[0].requests, 2)
  })
})

test('невалидные значения usage пропускаются и учитываются в skippedUsage', async () => {
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [{ header: { id: 'bad-usage', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'bad-usage', createdAt: ts },
      events: [
        {
          type: 'assistant/message',
          time: ts,
          data: {
            message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
            usage: {
              inputTokens: '100',
              outputTokens: 50,
              cacheReadTokens: 1e21,
              cacheWriteTokens: 0,
            },
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(payload.skippedUsage, 2)
    const row = payload.sessions.find((item) => item.id === 'bad-usage')
    assert.equal(row.skippedUsage, 2)
    assert.equal(row.input, 0)
    assert.equal(row.cacheRead, 0)
    assert.equal(row.output, 50)
    assert.equal(row.models['deepseek-flash'].peak.output, 50)
  })
})

test('отсутствующие поля usage не увеличивают skippedUsage', async () => {
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const makeEvent = (usage) => ({
    type: 'assistant/message',
    time: ts,
    data: {
      message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
      usage,
    },
  })
  const plugin = createHarness({
    records: [{ header: { id: 'partial-usage', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'partial-usage', createdAt: ts },
      events: [
        makeEvent({ inputTokens: 5 }),
        makeEvent({ outputTokens: 3, cacheReadTokens: 2 }),
        makeEvent({}),
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'partial-usage')
    assert.equal(payload.skippedUsage, 0)
    assert.equal(row.skippedUsage, 0)
    assert.equal(row.input, 5)
    assert.equal(row.output, 3)
    assert.equal(row.cacheRead, 2)
    assert.equal(row.requests, 3)
  })
})

test('usage не-объект считается пропущенным, а не нулевым', async () => {
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const message = (usage) => ({
    type: 'assistant/message',
    time: ts,
    data: {
      message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
      usage,
    },
  })
  const plugin = createHarness({
    records: [{ header: { id: 'malformed-usage', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'malformed-usage', createdAt: ts },
      events: [
        message('bad'),
        message([]),
        {
          type: 'assistant/attempt',
          time: ts,
          data: {
            turn: 1,
            step: 1,
            stream: [{ type: 'chunk', time: ts, chunk: { type: 'usage', usage: 42 } }],
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'malformed-usage')
    assert.equal(row.requests, 3)
    assert.equal(row.skippedUsage, 3)
    assert.equal(payload.skippedUsage, 3)
    assert.equal(row.input, 0)
  })
})

test('границы пиковых окон: полуинтервалы [01:00,04:00) и [06:00,10:00)', async () => {
  const date = [2026, 8, 16] // среда, после 10.09.2026
  const cases = [
    ['00:59', 0, 59, false],
    ['01:00', 1, 0, true],
    ['03:59', 3, 59, true],
    ['04:00', 4, 0, false],
    ['05:59', 5, 59, false],
    ['06:00', 6, 0, true],
    ['09:59', 9, 59, true],
    ['10:00', 10, 0, false],
  ]
  const byId = new Map()
  const records = cases.map(([label, hours, minutes, expectedPeak]) => {
    const id = 'peak-boundary-' + label
    const time = Date.UTC(date[0], date[1], date[2], hours, minutes, 0)
    byId.set(id, { time, expectedPeak })
    return { header: { id, createdAt: time, cwd: '/work/app' }, live: false }
  })
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records,
    readSession: (id) => {
      const { time } = byId.get(id)
      return {
        session: { id, createdAt: time },
        events: [
          {
            type: 'assistant/message',
            time,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
              usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
            },
          },
        ],
      }
    },
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    for (const [label] of cases) {
      const id = 'peak-boundary-' + label
      const { expectedPeak } = byId.get(id)
      const row = payload.sessions.find((item) => item.id === id)
      const groups = row.models['deepseek-v4-pro']
      assert.equal(groups.peak.input, expectedPeak ? 1 : 0, label + ' peak')
      assert.equal(groups.offPeak.input, expectedPeak ? 0 : 1, label + ' offPeak')
    }
  })
})

test('HEAD отвечает без сбора данных', async () => {
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [{ header: { id: 'head-session', createdAt: 0, cwd: '/work/app' }, live: false }],
    readSession: () => {
      throw new Error('HEAD не должен читать журнал')
    },
  })

  await withFetch(fetchImpl, async () => {
    const response = await plugin.call('HEAD', '/expenses-panel/data')
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-type'], 'application/json; charset=utf-8')
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.body, undefined)
    assert.equal(plugin.readCalls.length, 0)
    assert.equal(plugin.titleCalls.length, 0)
  })
})

test('первый запрос не ждёт внешнюю сеть', async () => {
  const originalFetch = globalThis.fetch
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  globalThis.fetch = async (url) => {
    await gate
    const text = url === PRICING_URL ? SAMPLE_PRICING : SAMPLE_CBR
    const bytes = new TextEncoder().encode(text)
    return {
      ok: true,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(bytes.byteLength) : null) },
      async arrayBuffer() {
        return bytes
      },
    }
  }
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const plugin = createHarness({
    records: [{ header: { id: 'first-load', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({ session: { id: 'first-load', createdAt: ts }, events: [] }),
  })

  try {
    const request = plugin.get('/expenses-panel/data')
    const result = await Promise.race([
      request,
      new Promise((resolve) => setTimeout(() => resolve(null), 100)),
    ])
    assert.ok(result, 'ответ не должен ждать внешнюю сеть')
    assert.equal(result.response.status, 200)
    assert.equal(result.payload.pricing.live, false)
    assert.equal(result.payload.ratesRefreshing, true)
    release()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const after = await plugin.get('/expenses-panel/data')
    assert.equal(after.payload.pricing.live, true)
    assert.equal(after.payload.rate.live, true)
  } finally {
    release()
    globalThis.fetch = originalFetch
  }
})

test('нечитаемая сессия не искажает итоги', async () => {
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [
      { header: { id: 'ok', createdAt: ts, cwd: '/work/app' }, live: false },
      { header: { id: 'bad', createdAt: ts, cwd: '/work/lib' }, live: false },
    ],
    readSession: (id) => {
      if (id === 'bad') {
        throw new Error('не удалось открыть C:\\Users\\Ivan\\secret-project\\session.json')
      }
      return {
        session: { id: 'ok', createdAt: ts },
        events: [
          {
            type: 'assistant/message',
            time: ts,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
            },
          },
          {
            type: 'assistant/message',
            time: ts,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
            },
          },
        ],
      }
    },
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const ok = payload.sessions.find((item) => item.id === 'ok')
    const bad = payload.sessions.find((item) => item.id === 'bad')
    assert.equal(ok.input, 20)
    assert.equal(ok.requests, 2)
    assert.equal(bad.error, 'не удалось прочитать журнал сессии')
    assert.equal(bad.input, 0)
    assert.equal(bad.requests, 0)
    assert.equal(JSON.stringify(payload).includes('secret-project'), false)
    assert.equal(payload.skippedUsage, 0)
  })
})

test('ошибка refresh=1 не возвращает старый кеш на следующем обычном GET', async () => {
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let fail = false
  const plugin = createHarness({
    records: [{ header: { id: 'cached', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: (id) => {
      if (fail) throw new Error('журнал временно недоступен')
      return {
        session: { id, createdAt: ts },
        events: [
          {
            type: 'assistant/message',
            time: ts,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
              usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
            },
          },
        ],
      }
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(first.payload.sessions[0].error, null)
    assert.equal(first.payload.sessions[0].input, 100)

    fail = true
    const forced = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(forced.payload.sessions[0].error, 'не удалось прочитать журнал сессии')
    assert.equal(forced.payload.sessions[0].input, 0)

    const afterFailure = await plugin.get('/expenses-panel/data')
    assert.equal(
      afterFailure.payload.sessions[0].error,
      'не удалось прочитать журнал сессии',
      'ошибка refresh не должна сменяться старым успешным кешем',
    )
    assert.equal(afterFailure.payload.sessions[0].input, 0)

    fail = false
    const recovered = await plugin.get('/expenses-panel/data')
    assert.equal(recovered.payload.sessions[0].error, null)
    assert.equal(recovered.payload.sessions[0].input, 100)
  })
})

test('некорректный ответ readSession помечает строку ошибкой чтения', async () => {
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const responses = {
    null: null,
    missing: { session: { id: 'missing', createdAt: ts } },
    badEvents: { session: { id: 'badEvents', createdAt: ts }, events: null },
  }
  const plugin = createHarness({
    records: Object.keys(responses).map((id) => ({
      header: { id, createdAt: ts, cwd: '/work/app' },
      live: false,
    })),
    readSession: (id) => responses[id],
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    for (const id of Object.keys(responses)) {
      const row = payload.sessions.find((item) => item.id === id)
      assert.equal(row.error, 'не удалось прочитать журнал сессии')
      assert.equal(row.input, 0)
      assert.equal(row.requests, 0)
    }
  })
})

test('не-массив listSessions приводит к явной ошибке вместо пустого отчёта', async () => {
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    listSessions: () => null,
    readSession: () => ({ session: {}, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const { response, payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(response.status, 500)
    assert.equal(payload.error, 'внутренняя ошибка сервера')
  })
})

test('записи listSessions без header.id пропускаются, остальные сессии собираются', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [
      null,
      { live: false },
      { header: { id: 'healthy', createdAt: ts, cwd: '/work/app' }, live: false },
    ],
    readSession: (id) => ({
      session: { id, createdAt: ts },
      events: [
        {
          type: 'assistant/message',
          time: ts,
          data: {
            message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
            usage: { inputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2 },
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { response, payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(response.status, 200)
    assert.deepEqual(payload.sessions.map((row) => row.id), ['healthy'])
    assert.equal(payload.sessions[0].input, 11)
    assert.equal(payload.invalidRecords, 2)
    assert.equal(plugin.warnings.length, 1)
    assert.equal(plugin.warnings[0][1], 2)
    assert.deepEqual(plugin.titleCalls, ['healthy'])
    assert.deepEqual(plugin.readCalls, ['healthy'])
  })
})

test('путь из ошибки listSessions не попадает в HTTP 500', async () => {
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    listSessions: () => {
      throw new Error('не удалось открыть C:\\Users\\Ivan\\secret-project\\sessions.json')
    },
    readSession: () => ({ session: {}, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const { response, payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(response.status, 500)
    assert.equal(payload.error, 'внутренняя ошибка сервера')
    assert.equal(JSON.stringify(payload).includes('secret-project'), false)
  })
})

test('без строк PEAK тарифы остаются live:false с ошибкой парсера', async () => {
  const pricingWithoutPeak = SAMPLE_PRICING.split('\n')
    .filter((line) => !line.includes('| PEAK |'))
    .join('\n')
  const { fetchImpl } = createFetchStub({ pricing: pricingWithoutPeak })
  const plugin = createHarness({
    records: [],
    readSession: () => ({ session: {}, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(payload.pricing.live, false)
    assert.match(payload.pricing.error, /не хватает цены .*peak/)
    assert.equal(payload.rate.live, true)
  })
})

test('переход суток пересчитывает «Сегодня»', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const before = new Date(2026, 11, 16, 23, 59, 30).getTime()
  t.mock.timers.setTime(before)
  const { fetchImpl } = createFetchStub()
  let reads = 0
  const plugin = createHarness({
    records: [{ header: { id: 'day', createdAt: before, cwd: '/work/app' }, live: false }],
    readSession: () => {
      reads += 1
      return {
        session: { id: 'day', createdAt: before },
        events: [
          {
            type: 'assistant/message',
            time: before,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
            },
          },
        ],
      }
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(first.payload.today, '2026-12-16')
    assert.equal(first.payload.sessions[0].today.input, 10)
    t.mock.timers.tick(60 * 1000)
    const next = await plugin.get('/expenses-panel/data')
    assert.equal(next.payload.today, '2026-12-17')
    assert.equal(next.payload.sessions[0].today.input, 0)
    assert.equal(reads, 2)
  })
})

test('фоновое обновление курса выставляет ratesRefreshing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 16, 12, 0, 0))
  const base = createFetchStub()
  let holdRate = false
  let releaseRate
  const rateGate = new Promise((resolve) => {
    releaseRate = resolve
  })
  async function fetchImpl(url) {
    if (holdRate && url === RATE_URL) await rateGate
    return base.fetchImpl(url)
  }
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  const plugin = createHarness({
    records: [{ header: { id: 'bg', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({ session: { id: 'bg', createdAt: ts }, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    const oldFetchedAt = first.payload.rate.fetchedAt
    assert.ok(oldFetchedAt > 0)
    t.mock.timers.tick(60 * 60 * 1000 + 1000)
    holdRate = true
    const background = await plugin.get('/expenses-panel/data')
    assert.equal(background.payload.ratesRefreshing, true)
    assert.equal(background.payload.rate.fetchedAt, oldFetchedAt)
    releaseRate()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const updated = await plugin.get('/expenses-panel/data')
    assert.equal(updated.payload.ratesRefreshing, false)
    assert.ok(updated.payload.rate.fetchedAt > oldFetchedAt)
  })
})

test('пока фоновый курс не загружен, follow-up GET не запускает полный collect', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 16, 12, 0, 0))
  const base = createFetchStub()
  let holdRate = false
  let releaseRate
  const rateGate = new Promise((resolve) => {
    releaseRate = resolve
  })
  async function fetchImpl(url) {
    if (holdRate && url === RATE_URL) await rateGate
    return base.fetchImpl(url)
  }
  const ts = Date.UTC(2026, 11, 8, 2, 0, 0)
  let listCalls = 0
  let readCalls = 0
  const plugin = createHarness({
    listSessions: () => {
      listCalls += 1
      return [{ header: { id: 'bg-loop', createdAt: ts, cwd: '/work/app' }, live: false }]
    },
    readSession: () => {
      readCalls += 1
      return { session: { id: 'bg-loop', createdAt: ts }, events: [] }
    },
  })

  await withFetch(fetchImpl, async () => {
    await plugin.get('/expenses-panel/data?rates=1')
    t.mock.timers.tick(60 * 60 * 1000 + 1000)
    holdRate = true
    const background = await plugin.get('/expenses-panel/data')
    assert.equal(background.payload.ratesRefreshing, true)
    assert.equal(listCalls, 2, 'запрос, запустивший фоновый курс, собирает отчёт как обычно')
    assert.equal(readCalls, 1)

    const followUp = await plugin.get('/expenses-panel/data')
    assert.equal(followUp.payload.ratesRefreshing, true)
    assert.equal(listCalls, 2, 'follow-up не должен запускать новый обход сессий')
    assert.equal(readCalls, 1, 'follow-up не должен перечитывать журналы')

    releaseRate()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const updated = await plugin.get('/expenses-panel/data')
    assert.equal(updated.payload.ratesRefreshing, false)
    assert.equal(listCalls, 3, 'после фонового обновления обычный GET собирает свежий отчёт')
    assert.ok(updated.payload.rate.fetchedAt > background.payload.rate.fetchedAt)
  })
})

test('исторический тариф применяется только к прямым провайдерам DeepSeek', async () => {
  const ts = Date.UTC(2026, 8, 1, 5, 0, 0)
  const { fetchImpl } = createFetchStub()
  const event = (provider, input) => ({
    type: 'assistant/message',
    time: ts,
    data: {
      message: { source: { kind: 'model', provider, model: 'deepseek-v4-flash' } },
      usage: { inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    },
  })
  const plugin = createHarness({
    records: [{ header: { id: 'providers', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'providers', createdAt: ts },
      events: [event('other', 100), event('deepseek-official', 200)],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'providers')
    assert.equal(row.models['other::deepseek-v4-flash'].offPeak.input, 100)
    assert.equal(row.models['deepseek-v4-flash@2026-08-16'].offPeak.input, 200)
    assert.equal(row.models['deepseek-v4-flash'], undefined)
  })
})

test('миллисекундные границы периодов тарификации', async () => {
  const cases = [
    ['before', Date.UTC(2026, 7, 16, 15, 59, 59, 999), 'before-peak-pricing'],
    ['start', Date.UTC(2026, 7, 16, 16, 0, 0, 0), 'deepseek-v4-flash@2026-08-16'],
    ['before-current', Date.UTC(2026, 8, 10, 3, 59, 59, 999), 'deepseek-v4-flash@2026-08-16'],
    ['current', Date.UTC(2026, 8, 10, 4, 0, 0, 0), 'deepseek-v4-flash'],
  ]
  const byId = new Map()
  const records = cases.map(([id, time]) => {
    byId.set(id, time)
    return { header: { id, createdAt: time, cwd: '/work/app' }, live: false }
  })
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records,
    readSession: (id) => {
      const time = byId.get(id)
      return {
        session: { id, createdAt: time },
        events: [
          {
            type: 'assistant/message',
            time,
            data: {
              message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-v4-flash' } },
              usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
            },
          },
        ],
      }
    },
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    for (const [id, , expected] of cases) {
      const row = payload.sessions.find((item) => item.id === id)
      assert.deepEqual(Object.keys(row.models), [expected], id)
    }
  })
})

test('служебные имена моделей сохраняются как собственные группы', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const specialModels = ['__proto__', 'constructor', 'toString', 'hasOwnProperty']
  const { fetchImpl } = createFetchStub()
  const plugin = createHarness({
    records: [{ header: { id: 'special', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'special', createdAt: ts },
      events: specialModels.map((model) => ({
        type: 'assistant/message',
        time: ts,
        data: {
          message: { source: { kind: 'model', provider: 'deepseek-account', model } },
          usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        },
      })),
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'special')
    assert.equal(row.error, null)
    assert.equal(row.input, specialModels.length)
    assert.equal(row.requests, specialModels.length)
    const expectedModels = specialModels.map((model) => model.toLowerCase()).sort()
    assert.deepEqual(Object.keys(row.models).sort(), expectedModels)
    for (const model of expectedModels) {
      assert.equal(row.models[model].offPeak.input + row.models[model].peak.input, 1)
    }
  })
})

test('fork-inherited события не удваивают расходы ребёнка', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const message = (inputTokens) => ({
    type: 'assistant/message',
    time: ts,
    data: {
      message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
      usage: { inputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    },
  })
  const plugin = createHarness({
    records: [{ header: { id: 'fork-child', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'fork-child', createdAt: ts },
      inheritedEventCount: 1,
      events: [message(100), message(5)],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'fork-child')
    assert.equal(row.requests, 1)
    assert.equal(row.input, 5)
    assert.equal(row.models['deepseek-flash'].peak.input + row.models['deepseek-flash'].offPeak.input, 5)
  })
})

test('реальный журнал Harness: attempt без usage и успешное message не удваивают токены', async () => {
  // Значения из реального журнала Harness: группа turn=3/step=10,
  // события seq 14, 650, 653, 656, 660 (три неуспешных attempt и message).
  const contextTime = 1793085890684
  const attemptTime = 1793094965736
  const messageTime = 1793095757817
  const attempt = (seq, time, code) => ({
    type: 'assistant/attempt',
    seq,
    time,
    data: {
      turn: 3,
      step: 10,
      stream: [{
        type: 'chunk',
        time,
        chunk: { type: 'finish', reason: { kind: 'error', failure: { message: code, code } } },
      }],
    },
  })
  const { fetchImpl } = createFetchStub()
  const messageUsage = {
    inputTokens: 83753,
    outputTokens: 3945,
    cacheReadTokens: 8576,
    cacheWriteTokens: 0,
    totalTokens: 96274,
  }
  const plugin = createHarness({
    records: [{ header: { id: 'retry-real', createdAt: messageTime, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'retry-real', createdAt: messageTime },
      inheritedEventCount: 0,
      events: [
        {
          type: 'request/context',
          seq: 14,
          time: contextTime,
          data: { provider: 'deepseek-account', model: 'deepseek-flash' },
        },
        attempt(650, attemptTime, 'IMAGE_OFFLOAD_REQUIRED'),
        attempt(653, 1793095265787, 'TIMEOUT'),
        attempt(656, 1793095513477, 'TRANSPORT'),
        {
          type: 'assistant/message',
          seq: 660,
          time: messageTime,
          data: {
            turn: 3,
            step: 10,
            message: {
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
              content: [],
            },
            usage: messageUsage,
            stream: [],
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'retry-real')
    assert.equal(row.error, null)
    assert.equal(row.requests, 4)
    assert.equal(row.input, 83753)
    assert.equal(row.output, 3945)
    assert.equal(row.cacheRead, 8576)
    assert.equal(row.modelNames[0], 'deepseek-flash')
  })
})

test('assistant/attempt с ненулевым stream usage суммируется с usage другого attempt', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const attemptUsage = { inputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20 }
  const messageUsage = { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100 }
  const plugin = createHarness({
    records: [{ header: { id: 'retry-usage', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({
      session: { id: 'retry-usage', createdAt: ts },
      inheritedEventCount: 0,
      events: [
        {
          type: 'request/context',
          time: ts,
          data: { provider: 'deepseek-account', model: 'deepseek-flash' },
        },
        {
          type: 'assistant/attempt',
          time: ts,
          data: {
            turn: 1,
            step: 1,
            stream: [{ type: 'chunk', time: ts, chunk: { type: 'usage', usage: attemptUsage } }],
          },
        },
        {
          type: 'assistant/message',
          time: ts,
          data: {
            message: {
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
              content: [],
            },
            usage: messageUsage,
            stream: [],
          },
        },
      ],
    }),
  })

  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    const row = payload.sessions.find((item) => item.id === 'retry-usage')
    assert.equal(row.error, null)
    assert.equal(row.requests, 2)
    assert.equal(row.input, 1200)
    assert.equal(row.output, 120)
  })
})

test('принудительная сборка ждёт обычную и не откатывает свежий lastResult', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  const makeEvent = () => ({
    type: 'assistant/message',
    time: ts,
    data: {
      message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
      usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    },
  })
  let calls = 0
  let releaseFirst
  const plugin = createHarness({
    records: [{ header: { id: 'race', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => {
      calls += 1
      if (calls === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve({ session: { id: 'race', createdAt: ts }, events: [makeEvent()] })
        })
      }
      return { session: { id: 'race', createdAt: ts }, events: [makeEvent(), makeEvent()] }
    },
  })

  await withFetch(fetchImpl, async () => {
    const normal = plugin.get('/expenses-panel/data?rates=1')
    while (calls < 1) await new Promise((resolve) => setImmediate(resolve))
    const forced = plugin.get('/expenses-panel/data?refresh=1')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls, 1, 'принудительная сборка не должна стартовать параллельно')
    releaseFirst()
    const normalResult = await normal
    const forcedResult = await forced
    assert.equal(normalResult.payload.sessions[0].requests, 1)
    assert.equal(forcedResult.payload.sessions[0].requests, 2)
    assert.equal(calls, 2)

    const throttled = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(throttled.payload.throttled, true)
    assert.equal(throttled.payload.sessions[0].requests, 2)
  })
})

test('ответ использует снимок тарифов, по которому классифицированы строки', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const t0 = Date.UTC(2026, 11, 21, 2, 0, 0)
  t.mock.timers.setTime(t0)
  const ts = Date.UTC(2026, 11, 21, 3, 30, 0) // понедельник, 03:30 UTC: пик в старом окне
  const { state, fetchImpl } = createFetchStub()
  let reads = 0
  let release
  const result = {
    session: { id: 'snapshot', createdAt: ts },
    inheritedEventCount: 0,
    events: [
      {
        type: 'assistant/message',
        time: ts,
        data: {
          message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
          usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        },
      },
    ],
  }
  const plugin = createHarness({
    records: [{ header: { id: 'snapshot', createdAt: ts, cwd: '/work/app' }, live: true }],
    readSession: () => {
      reads += 1
      if (reads === 1) return result
      return new Promise((resolve) => {
        release = () => resolve(result)
      })
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    assert.deepEqual(first.payload.pricing.peakWindowsUtc, [[60, 240], [360, 600]])
    t.mock.timers.tick(31 * 1000)
    state.pricing = SAMPLE_PRICING.replace(
      /Peak hours are .*? UTC/,
      'Peak hours are 02:00 - 03:00 and 04:00 - 05:00 UTC',
    )
    const normal = plugin.get('/expenses-panel/data')
    while (reads < 2) await new Promise((resolve) => setImmediate(resolve))
    const rateRefresh = plugin.get('/expenses-panel/data?rates=1')
    while (state.calls < 4) await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    release()
    const [normalResult, rateResult] = await Promise.all([normal, rateRefresh])
    assert.equal(normalResult.response.status, 200)
    assert.equal(rateResult.response.status, 200)
    assert.deepEqual(normalResult.payload.pricing.peakWindowsUtc, [[60, 240], [360, 600]])
    const row = normalResult.payload.sessions.find((item) => item.id === 'snapshot')
    assert.equal(row.models['deepseek-flash'].peak.input, 1)
  })
})

test('обычный GET во время ожидания refresh не присоединяется к падающей сборке', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let listCalls = 0
  let rejectFirst
  const plugin = createHarness({
    listSessions: () => {
      listCalls += 1
      if (listCalls === 1) {
        return new Promise((_, reject) => {
          rejectFirst = () => reject(new Error('временный сбой'))
        })
      }
      return [{ header: { id: 'queued', createdAt: ts, cwd: '/work/app' }, live: false }]
    },
    readSession: () => ({ session: { id: 'queued', createdAt: ts }, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const normal = plugin.get('/expenses-panel/data?rates=1')
    while (listCalls < 1) await new Promise((resolve) => setImmediate(resolve))
    const forced = plugin.get('/expenses-panel/data?refresh=1')
    await new Promise((resolve) => setImmediate(resolve))
    const lateNormal = plugin.get('/expenses-panel/data')
    rejectFirst()
    const [normalResult, forcedResult, lateResult] = await Promise.all([normal, forced, lateNormal])
    assert.equal(normalResult.response.status, 500)
    assert.equal(forcedResult.response.status, 200)
    assert.equal(lateResult.response.status, 200)
  })
})

test('сбой заголовков не повторяется каждым запросом и live-сессия не обновляет его вечно', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let titleAttempts = 0
  const plugin = createHarness({
    records: [{ header: { id: 'live-title', createdAt: ts, cwd: '/work/app' }, live: true }],
    readSession: () => ({ session: { id: 'live-title', createdAt: ts }, events: [] }),
    readTitleSnapshots: async () => {
      titleAttempts += 1
      throw new Error('сервис заголовков недоступен')
    },
  })

  await withFetch(fetchImpl, async () => {
    await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(titleAttempts, 1)
    await plugin.get('/expenses-panel/data')
    assert.equal(titleAttempts, 1, 'ошибка заголовков должна кэшироваться по TTL')
  })
})

test('ошибка заголовка live-сессии восстанавливается после TTL', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  t.mock.timers.setTime(ts)
  const { fetchImpl } = createFetchStub()
  let titleAttempts = 0
  const plugin = createHarness({
    records: [{ header: { id: 'live-title-retry', createdAt: ts, cwd: '/work/app' }, live: true }],
    readSession: () => ({ session: { id: 'live-title-retry', createdAt: ts }, events: [] }),
    readTitleSnapshots: async (ids) => {
      titleAttempts += 1
      if (titleAttempts === 1) throw new Error('сервис заголовков недоступен')
      return ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: { title: { title: 'Восстановленный заголовок' } },
      }))
    },
  })

  await withFetch(fetchImpl, async () => {
    await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(titleAttempts, 1)
    t.mock.timers.tick(TITLE_ERROR_TTL_MS - 60 * 1000)
    await plugin.get('/expenses-panel/data')
    assert.equal(titleAttempts, 1)
    t.mock.timers.tick(60 * 1000 + 1000)
    const result = await plugin.get('/expenses-panel/data')
    assert.equal(titleAttempts, 2)
    assert.equal(result.payload.sessions[0].title, 'Восстановленный заголовок')
  })
})

test('успешный ответ без заголовка очищает старое значение при refresh=1', async () => {
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let titleCalls = 0
  const plugin = createHarness({
    records: [{ header: { id: 'title-clear', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => ({ session: { id: 'title-clear', createdAt: ts }, events: [] }),
    readTitleSnapshots: async (ids) => {
      titleCalls += 1
      if (titleCalls === 1) {
        return ids.map((id) => ({
          sessionId: id,
          status: 'fulfilled',
          value: { title: { title: 'Старый заголовок' } },
        }))
      }
      return ids.map((id) => ({ sessionId: id, status: 'fulfilled', value: {} }))
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(first.payload.sessions[0].title, 'Старый заголовок')
    const refreshed = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(refreshed.payload.sessions[0].title, null)
  })
})

test('зависший readSession не запускается повторно до завершения исходного чтения', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let reads = 0
  let releaseFirst
  const result = {
    session: { id: 'slow', createdAt: ts },
    events: [
      {
        type: 'assistant/message',
        time: ts,
        data: {
          message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
          usage: { inputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        },
      },
    ],
  }
  const plugin = createHarness({
    records: [{ header: { id: 'slow', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => {
      reads += 1
      if (reads === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve(result)
        })
      }
      return result
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = plugin.get('/expenses-panel/data?rates=1')
    while (!plugin.readCalls.includes('slow')) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
    const firstResult = await first
    const row = firstResult.payload.sessions.find((item) => item.id === 'slow')
    assert.equal(row.error, 'не удалось прочитать журнал сессии')
    assert.equal(row.input, 0)

    const second = await plugin.get('/expenses-panel/data')
    assert.equal(second.payload.sessions.find((item) => item.id === 'slow').error, 'не удалось прочитать журнал сессии')
    assert.equal(reads, 1, 'второй запрос не должен запускать новое зависшее чтение')

    releaseFirst()
    await new Promise((resolve) => setImmediate(resolve))
    const third = await plugin.get('/expenses-panel/data')
    assert.equal(third.payload.sessions.find((item) => item.id === 'slow').input, 7)
    assert.equal(reads, 2)
  })
})

test('refresh=1 после таймаута readSession запускает новое чтение, старый результат не затирает новый', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 20, 2, 0, 0))
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let reads = 0
  let releaseFirst
  const snapshot = (input) => ({
    session: { id: 'retry-read', createdAt: ts },
    events: [
      {
        type: 'assistant/message',
        time: ts,
        data: {
          message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
          usage: { inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        },
      },
    ],
  })
  const plugin = createHarness({
    records: [{ header: { id: 'retry-read', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => {
      reads += 1
      if (reads === 1) {
        return new Promise((resolve) => {
          releaseFirst = () => resolve(snapshot(99))
        })
      }
      return snapshot(7)
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = plugin.get('/expenses-panel/data?rates=1')
    while (reads < 1) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
    const timedOut = await first
    assert.equal(timedOut.payload.sessions[0].error, 'не удалось прочитать журнал сессии')

    const normal = await plugin.get('/expenses-panel/data')
    assert.equal(reads, 1, 'обычный запрос не должен запускать второе чтение после таймаута')
    assert.equal(normal.payload.sessions[0].error, 'не удалось прочитать журнал сессии')

    const forced = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(reads, 2, 'force=true должен запустить одно новое чтение')
    assert.equal(forced.payload.sessions[0].error, null)
    assert.equal(forced.payload.sessions[0].input, 7)

    releaseFirst()
    await new Promise((resolve) => setImmediate(resolve))
    const afterLateResult = await plugin.get('/expenses-panel/data')
    assert.equal(afterLateResult.payload.sessions[0].input, 7, 'старый результат не должен затирать новый')
    assert.equal(afterLateResult.payload.sessions[0].error, null)
    assert.equal(reads, 2)
  })
})

test('после таймаута одновременно допускаются не более двух незавершённых readSession', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 20, 2, 0, 0))
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let reads = 0
  const plugin = createHarness({
    records: [{ header: { id: 'two-pending', createdAt: ts, cwd: '/work/app' }, live: false }],
    readSession: () => {
      reads += 1
      return new Promise(() => {})
    },
  })

  await withFetch(fetchImpl, async () => {
    const first = plugin.get('/expenses-panel/data?rates=1')
    while (reads < 1) await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
    await first

    let forcedSettled = false
    const forced = plugin.get('/expenses-panel/data?refresh=1')
    forced.then(() => {
      forcedSettled = true
    })
    while (reads < 2 && !forcedSettled) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(reads, 2, 'первый force после таймаута должен запустить второе чтение')
    assert.equal(forcedSettled, false, 'новое чтение должно оставаться незавершённым до таймаута')
    t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
    const secondTimedOut = await forced
    assert.equal(secondTimedOut.payload.sessions[0].error, 'не удалось прочитать журнал сессии')

    const thirdAttempt = await plugin.get('/expenses-panel/data?refresh=1')
    assert.equal(thirdAttempt.payload.sessions[0].error, 'не удалось прочитать журнал сессии')
    assert.equal(reads, 2, 'третье незавершённое чтение запускать нельзя')
  })
})

test('таймаут listSessions передаёт AbortSignal в Harness', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { fetchImpl } = createFetchStub()
  let signal = null
  const plugin = createHarness({
    listSessions: (value) => {
      signal = value
      return new Promise(() => {})
    },
    readSession: () => ({ session: {}, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const pending = plugin.get('/expenses-panel/data?rates=1')
    while (!signal) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
    const result = await pending
    assert.equal(result.response.status, 500)
    assert.equal(signal.aborted, true)
  })
})

test('таймаут readTitleSnapshots передаёт AbortSignal в Harness', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  const { fetchImpl } = createFetchStub()
  let signal = null
  const plugin = createHarness({
    records: [{ header: { id: 'titles-timeout', createdAt: ts, cwd: '/work/app' }, live: false }],
    readTitleSnapshots: (ids, value) => {
      signal = value
      return new Promise(() => {})
    },
    readSession: () => ({ session: { id: 'titles-timeout', createdAt: ts }, events: [] }),
  })

  await withFetch(fetchImpl, async () => {
    const pending = plugin.get('/expenses-panel/data?rates=1')
    while (!signal) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(signal.aborted, false)
    t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
    const result = await pending
    assert.equal(result.response.status, 200)
    assert.equal(signal.aborted, true)
  })
})

test('общий дедлайн сбора ограничивает время и возвращает частичный результат', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  t.mock.timers.setTime(ts)
  const total = 25
  const records = Array.from({ length: total }, (_, index) => ({
    header: { id: 'deadline-' + index, createdAt: ts, cwd: '/work/app' },
    live: false,
  }))
  const { fetchImpl } = createFetchStub()
  let reads = 0
  const plugin = createHarness({
    records,
    readSession: (id) => {
      reads += 1
      if (id === 'deadline-0' || id === 'deadline-1') {
        return {
          session: { id, createdAt: ts },
          events: [
            {
              type: 'assistant/message',
              time: ts,
              data: {
                message: {
                  source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
                },
                usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
              },
            },
          ],
        }
      }
      return new Promise(() => {})
    },
  })
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  await withFetch(fetchImpl, async () => {
    const pending = plugin.get('/expenses-panel/data?rates=1')
    while (reads < 6) await flush()
    for (let step = 0; step < 4; step += 1) {
      t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
      await flush()
    }
    t.mock.timers.tick(COLLECT_DEADLINE_MS - 4 * SESSION_READ_TIMEOUT_MS)
    await flush()
    const result = await Promise.race([
      pending,
      new Promise((resolve) => setImmediate(() => resolve(null))),
    ])
    assert.ok(result, 'сбор должен завершиться по общему дедлайну')
    assert.equal(result.response.status, 200)
    const payload = result.payload
    assert.equal(payload.sessions.length, total)
    assert.equal(payload.partial, true)
    assert.equal(payload.deadlineExceeded, true)
    assert.equal(payload.sessions.find((row) => row.id === 'deadline-0').input, 5)
    assert.equal(payload.sessions.find((row) => row.id === 'deadline-1').error, null)
    const failed = payload.sessions.filter((row) => row.error)
    assert.equal(failed.length, total - 2)
    assert.ok(reads < total, 'после дедлайна новые чтения не запускаются: ' + reads)
  })
})

test('исчерпание общего бюджета не помечает незавершённые чтения как зависшие', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  t.mock.timers.setTime(ts)
  const total = 17
  const records = Array.from({ length: total }, (_, index) => ({
    header: { id: 'late-' + index, createdAt: ts, cwd: '/work/app' },
    live: false,
  }))
  const { fetchImpl } = createFetchStub()
  let reads = 0
  let releaseLast
  const plugin = createHarness({
    records,
    readSession: (id) => {
      reads += 1
      if (id === 'late-16') {
        return new Promise((resolve) => {
          releaseLast = () =>
            resolve({
              session: { id, createdAt: ts },
              events: [
                {
                  type: 'assistant/message',
                  time: ts,
                  data: {
                    message: {
                      source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
                    },
                    usage: { inputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
                  },
                },
              ],
            })
        })
      }
      return new Promise(() => {})
    },
  })
  const flush = async () => {
    for (let index = 0; index < 8; index += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  await withFetch(fetchImpl, async () => {
    const firstPromise = plugin.get('/expenses-panel/data?rates=1')
    while (reads < 4) await flush()
    for (let step = 0; step < 4; step += 1) {
      t.mock.timers.tick(SESSION_READ_TIMEOUT_MS)
      await flush()
    }
    t.mock.timers.tick(COLLECT_DEADLINE_MS - 4 * SESSION_READ_TIMEOUT_MS)
    await flush()
    const first = await Promise.race([
      firstPromise,
      new Promise((resolve) => setImmediate(() => resolve(null))),
    ])
    assert.ok(first, 'первый сбор должен завершиться по общему дедлайну')
    assert.equal(reads, total)
    const firstRow = first.payload.sessions.find((row) => row.id === 'late-16')
    assert.equal(firstRow.error, 'не удалось прочитать журнал сессии')
    assert.equal(first.payload.deadlineExceeded, true)
    assert.equal(typeof releaseLast, 'function')

    const secondPromise = plugin.get('/expenses-panel/data')
    await flush()
    releaseLast()
    await flush()
    const second = await Promise.race([
      secondPromise,
      new Promise((resolve) => setImmediate(() => resolve(null))),
    ])
    assert.ok(second, 'второй сбор должен дождаться того же чтения, а не запускать новое')
    assert.equal(reads, total, 'повторное чтение late-16 не должно запускаться')
    const secondRow = second.payload.sessions.find((row) => row.id === 'late-16')
    assert.equal(secondRow.error, null)
    assert.equal(secondRow.input, 7)
    assert.equal(second.payload.deadlineExceeded, false)
  })
})

test('refresh=1 по общему дедлайну сохраняет здоровый кеш и перечитывает stale-сессии', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const ts = Date.UTC(2026, 11, 20, 2, 0, 0)
  t.mock.timers.setTime(ts)
  const total = 30
  const records = Array.from({ length: total }, (_, index) => ({
    header: { id: 'cache-' + index, createdAt: ts, cwd: '/work/app' },
    live: false,
  }))
  const { fetchImpl } = createFetchStub()
  let slow = false
  let reads = 0
  const snapshot = (id) => ({
    session: { id, createdAt: ts },
    events: [
      {
        type: 'assistant/message',
        time: ts,
        data: {
          message: {
            source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
          },
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
        },
      },
    ],
  })
  const plugin = createHarness({
    records,
    readSession: (id) => {
      reads += 1
      if (!slow) return snapshot(id)
      return new Promise((resolve) => setTimeout(() => resolve(snapshot(id)), 8000))
    },
  })
  const flush = async () => {
    for (let index = 0; index < 8; index += 1) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  const sumInput = (payload) =>
    payload.sessions.reduce((sum, row) => sum + (typeof row.input === 'number' ? row.input : 0), 0)

  await withFetch(fetchImpl, async () => {
    const before = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(sumInput(before.payload), total * 10)
    assert.equal(reads, total)

    slow = true
    const readsBeforeRefresh = reads
    const refreshPromise = plugin.get('/expenses-panel/data?refresh=1')
    while (reads < readsBeforeRefresh + 4) await flush()
    for (let step = 0; step < 5; step += 1) {
      t.mock.timers.tick(8000)
      await flush()
    }
    assert.equal(reads, readsBeforeRefresh + 24)
    t.mock.timers.tick(5000)
    await flush()
    const refreshed = await Promise.race([
      refreshPromise,
      new Promise((resolve) => setImmediate(() => resolve(null))),
    ])
    assert.ok(refreshed, 'refresh должен завершиться по общему дедлайну')
    assert.equal(refreshed.payload.deadlineExceeded, true)
    assert.equal(sumInput(refreshed.payload), sumInput(before.payload))
    assert.ok(sumInput(refreshed.payload) >= sumInput(before.payload))
    const staleRows = refreshed.payload.sessions.filter((row) => row.stale === true)
    assert.equal(staleRows.length, 10)
    assert.ok(staleRows.every((row) => row.error === null && row.input === 10))

    t.mock.timers.tick(3000)
    await flush()
    slow = false
    const readsAfterRefresh = reads
    const after = await plugin.get('/expenses-panel/data')
    await flush()
    assert.equal(reads, readsAfterRefresh + 10, 'stale-сессии должны перечитаться')
    assert.equal(after.payload.sessions.filter((row) => row.stale === true).length, 0)
    assert.equal(after.payload.sessions.filter((row) => row.error).length, 0)
    assert.equal(sumInput(after.payload), total * 10)
  })
})

test('rates=1&refresh=1 после обновления курса не отдаёт старый payload', async () => {
  const originalNow = Date.now
  let fakeNow = Date.UTC(2026, 11, 20, 2, 0, 0)
  Date.now = () => fakeNow
  try {
    const { state, fetchImpl } = createFetchStub()
    const held = []
    let holdFetch = false
    const gatedFetch = async (url) => {
      if (!holdFetch) return fetchImpl(url)
      return new Promise((resolve, reject) => {
        held.push(() => fetchImpl(url).then(resolve, reject))
      })
    }
    const plugin = createHarness({
      records: [],
      readSession: () => ({ session: {}, events: [] }),
    })

    await withFetch(gatedFetch, async () => {
      const initial = await plugin.get('/expenses-panel/data?rates=1')
      assert.equal(initial.payload.rate.usdRub, 83.3603)
      fakeNow += 31 * 1000
      await plugin.get('/expenses-panel/data?refresh=1')

      fakeNow += RATE_TTL_MS
      state.cbr = SAMPLE_CBR.replace('83,3603', '90,0000')
      holdFetch = true
      const staleForced = plugin.get('/expenses-panel/data?refresh=1')
      while (held.length < 1) await new Promise((resolve) => setImmediate(resolve))
      const staleResult = await staleForced
      assert.equal(staleResult.payload.rate.usdRub, 83.3603)

      holdFetch = false
      await Promise.all(held.map((release) => release()))
      fakeNow += 5 * 1000
      const combined = await plugin.get('/expenses-panel/data?rates=1&refresh=1')
      assert.equal(combined.payload.rate.usdRub, 90)
      assert.equal(combined.payload.throttled, false)
    })
  } finally {
    Date.now = originalNow
  }
})
