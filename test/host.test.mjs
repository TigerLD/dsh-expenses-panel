import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

const PRICING_URL = 'https://api-docs.deepseek.com/quick_start/pricing.md'
const RATE_URL = 'https://www.cbr.ru/scripts/XML_daily.asp'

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

const PEAK = Date.UTC(2026, 11, 8, 2, 0, 0) // вторник, 02:00 UTC
const OFF_PEAK = Date.UTC(2026, 11, 8, 5, 0, 0) // вторник, 05:00 UTC
const WEEKEND = Date.UTC(2026, 11, 12, 2, 0, 0) // суббота, 02:00 UTC

function createFetchStub() {
  const state = { calls: 0, fail: false }

  async function fetchImpl(url) {
    state.calls += 1
    if (state.fail) throw new Error('сеть недоступна')
    const text = url === PRICING_URL ? SAMPLE_PRICING : url === RATE_URL ? SAMPLE_CBR : null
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

function createPlugin(ctxExtra = {}) {
  const routes = []
  const readCalls = []
  const titleCalls = []
  const now = Date.now()

  const ctx = {
    logger: { warn: () => {} },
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
      async listSessions() {
        return [
          { header: { id: 's1', createdAt: PEAK, cwd: '/work/app' }, live: false },
          { header: { id: 's2', createdAt: WEEKEND, cwd: '/work/lib' }, live: true },
        ]
      },
      async readTitleSnapshots(ids) {
        titleCalls.push(...ids)
        return ids.map((id) => ({
          sessionId: id,
          status: 'fulfilled',
          value: { title: { title: 'Сессия ' + id } },
        }))
      },
      async readSession(id) {
        readCalls.push(id)
        if (id === 's1') {
          return {
            session: { id: 's1', createdAt: PEAK, cwd: '/work/app' },
            events: [
              {
                type: 'assistant/message',
                time: PEAK,
                data: {
                  message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
                  usage: { inputTokens: 1000, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 100 },
                },
              },
              {
                type: 'assistant/message',
                time: OFF_PEAK,
                data: {
                  message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-v4-pro' } },
                  usage: { inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 50 },
                },
              },
              {
                type: 'assistant/message',
                time: OFF_PEAK,
                data: {
                  message: { source: { kind: 'model', provider: 'our-free-model', model: 'deepseek-flash' } },
                  usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
                },
              },
              {
                type: 'tool/call',
                time: PEAK,
              },
              {
                type: 'assistant/message',
                time: now,
                data: {
                  message: { source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } },
                  usage: { inputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 0, outputTokens: 2 },
                },
              },
            ],
          }
        }
        return {
          session: { id: 's2', createdAt: WEEKEND },
          events: [
            {
              type: 'assistant/message',
              time: WEEKEND,
              data: {
                message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
                usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
              },
            },
            {
              type: 'assistant/message',
              time: WEEKEND,
              data: {
                message: { source: { kind: 'model', model: 'deepseek-flash' } },
                usage: { inputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 },
              },
            },
          ],
        }
      },
      ...(ctxExtra.sessionQuery || {}),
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

  return { get, call, readCalls, titleCalls }
}

test('тарифы, курс, модели провайдеров и разбивка по периодам', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  t.mock.timers.setTime(Date.UTC(2026, 11, 16, 12, 0, 0))
  const { state, fetchImpl } = createFetchStub()
  const originalFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const plugin = createPlugin()
    const { response, payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(response.status, 200)
    assert.equal(state.calls, 2)
    assert.equal(payload.pricing.live, true)
    assert.equal(payload.rate.live, true)
    assert.equal(payload.rate.usdRub, 83.3603)
    assert.equal(payload.ratesRefreshing, false)
    assert.deepEqual(payload.pricing.peakWindowsUtc, [[60, 240], [360, 600]])
    assert.deepEqual(payload.pricing.peakWeekdays, [1, 2, 3, 4, 5])
    assert.equal(payload.pricing.peakWindowsConfirmed, true)
    assert.equal(payload.pricing.peakWeekdaysConfirmed, true)
    assert.equal(payload.pricing.peakHolidaysConfirmed, true)
    assert.ok(typeof payload.timezone === 'string' || payload.timezone === null)
    assert.equal(payload.pricing.models['deepseek-flash'].cacheHit.peak, 0.006)
    assert.equal(payload.pricing.models['deepseek-v4-pro'].output.offPeak, 1.98)

    const s1 = payload.sessions.find((row) => row.id === 's1')
    assert.equal(s1.input, 1517)
    assert.equal(s1.cacheRead, 203)
    assert.equal(s1.output, 153)
    assert.equal(s1.requests, 4)
    assert.equal(s1.toolCalls, 1)
    assert.deepEqual([...s1.modelNames].sort(), ['deepseek-flash', 'deepseek-v4-pro', 'our-free-model/deepseek-flash'])
    assert.equal(s1.models['deepseek-v4-pro'].offPeak.input, 500)
    assert.equal(s1.models['deepseek-v4-pro'].peak.input, 0)
    assert.equal(s1.models['deepseek-flash'].peak.input + s1.models['deepseek-flash'].offPeak.input, 1007)
    assert.equal(s1.models['our-free-model::deepseek-flash'].offPeak.input, 10)
    assert.equal(s1.today.input, 7)
    assert.equal(s1.today.cacheRead, 3)
    assert.equal(s1.today.output, 2)
    assert.equal(s1.today.requests, 1)
    assert.equal(s1.today.toolCalls, 0)

    const s2 = payload.sessions.find((row) => row.id === 's2')
    assert.equal(s2.models['deepseek-v4-pro'].offPeak.input, 10, 'суббота должна быть непиком')
    assert.equal(s2.models['deepseek-v4-pro'].peak.input, 0)
    assert.ok(s2.modelNames.includes('deepseek-v4-pro'), 'deepseek-official — доверенный провайдер')
    assert.equal(s2.models['unknown-provider::deepseek-flash'].offPeak.input, 5)
    assert.ok(s2.modelNames.includes('unknown-provider/deepseek-flash'))

    // Второй запрос: свежие тарифы и курс не перезапрашиваются, законченная
    // сессия берётся из кеша, активная перечитывается.
    plugin.readCalls.length = 0
    plugin.titleCalls.length = 0
    state.calls = 0
    await plugin.get('/expenses-panel/data')
    assert.deepEqual(plugin.readCalls, ['s2'])
    assert.deepEqual(plugin.titleCalls, [], 'заголовок live-сессии тоже кешируется по TTL')
    assert.equal(state.calls, 0)

    // refresh=1 перечитывает журналы, но не тарифы/курс.
    plugin.readCalls.length = 0
    plugin.titleCalls.length = 0
    await plugin.get('/expenses-panel/data?refresh=1')
    assert.deepEqual(plugin.readCalls, ['s1', 's2'])
    assert.deepEqual(plugin.titleCalls, ['s1', 's2'], 'ручное обновление перечитывает и заголовки')
    assert.equal(state.calls, 0)

    // rates=1 заново запрашивает оба внешних источника.
    state.calls = 0
    t.mock.timers.tick(30 * 1000)
    await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(state.calls, 2)

    // Ошибка сети: последние данные сохраняются, error заполняется, а
    // повторный обычный запрос не ждёт сеть из-за cooldown.
    state.fail = true
    state.calls = 0
    t.mock.timers.tick(30 * 1000)
    const failed = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(state.calls, 2)
    assert.equal(failed.payload.pricing.error, 'сеть недоступна')
    assert.equal(failed.payload.rate.error, 'сеть недоступна')
    assert.equal(failed.payload.rate.usdRub, 83.3603)
    assert.ok(failed.payload.pricing.models['deepseek-flash'])

    await plugin.get('/expenses-panel/data')
    assert.equal(state.calls, 2, 'cooldown не должен запускать сеть повторно')

    // Неподдерживаемый метод.
    const notAllowed = await plugin.call('POST', '/expenses-panel/data')
    assert.equal(notAllowed.status, 405)
    assert.equal(notAllowed.body, '{"error":"метод не поддерживается"}')
    assert.equal(Number(notAllowed.headers['content-length']), Buffer.byteLength(notAllowed.body))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('cooldown после ошибки без предыдущих данных', async () => {
  const { state, fetchImpl } = createFetchStub()
  const originalFetch = globalThis.fetch
  state.fail = true
  globalThis.fetch = fetchImpl
  try {
    const plugin = createPlugin()
    const first = await plugin.get('/expenses-panel/data')
    assert.equal(first.response.status, 200)
    assert.equal(first.payload.pricing.live, false)
    assert.equal(first.payload.ratesRefreshing, true, 'первый запрос не ждёт сеть')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const errored = await plugin.get('/expenses-panel/data')
    assert.equal(state.calls, 2)
    assert.equal(errored.payload.pricing.error, 'сеть недоступна')
    assert.equal(errored.payload.rate.error, 'сеть недоступна')
    assert.ok(errored.payload.rate.usdRub > 0)
    assert.equal(errored.payload.rate.date, '', 'резервный курс не должен иметь дату ЦБ')

    // После ошибки обычный запрос в течение cooldown не ходит в сеть.
    state.calls = 0
    await plugin.get('/expenses-panel/data')
    assert.equal(state.calls, 0)

    // Явная кнопка «Запросить курс и цены» пробует снова.
    await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(state.calls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})
