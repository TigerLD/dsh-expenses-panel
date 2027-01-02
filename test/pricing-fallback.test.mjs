import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'
import {
  BASELINE_PRICING,
  FORCED_RATES_MIN_INTERVAL_MS,
  PRICING_URL,
  RATE_URL,
} from '../constants.js'

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      captured = entry
    },
  },
}
await import('../client.js')
const ReactStub = {
  createElement: () => null,
  memo: (component) => component,
  Component: class {},
  Fragment: 'fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}
const clientPlugin = captured.factory(() => ReactStub)
const clientHelpers = clientPlugin.__test

const SAMPLE_CBR =
  '<ValCurs Date="16.12.2026"><Valute ID="R01235"><CharCode>USD</CharCode><Nominal>1</Nominal><Value>83,3603</Value></Valute></ValCurs>'

function pricingMarkdown({ proMissing } = {}) {
  const rows = [
    ['1M INPUT TOKENS / (CACHE HIT)', 'OFF-PEAK', '0.01', '0.03'],
    ['1M INPUT TOKENS / (CACHE HIT)', 'PEAK', '0.02', '0.06'],
    ['1M INPUT TOKENS / (CACHE MISS)', 'OFF-PEAK', '0.3', '0.7'],
    ['1M INPUT TOKENS / (CACHE MISS)', 'PEAK', '0.6', proMissing ? '' : '1.4'],
    ['1M OUTPUT TOKENS', 'OFF-PEAK', '0.9', '2.1'],
    ['1M OUTPUT TOKENS', 'PEAK', '1.8', '4.2'],
  ]
  return [
    '| MODEL | MODEL | MODEL | deepseek-flash | deepseek-v4-pro |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(([label, rate, flash, pro]) =>
      '| ' + ['PRICING(2)', label, rate, '$' + flash, pro ? '$' + pro : ''].join(' | ') + ' |',
    ),
    '',
    'Peak hours are 01:00 - 04:00 and 06:00 - 10:00 UTC, Monday through Friday, excluding Chinese public holidays.',
  ].join('\n')
}

function createFetchStub(pricing) {
  const state = { pricing }
  async function fetchImpl(url) {
    const text = url === PRICING_URL ? state.pricing : url === RATE_URL ? SAMPLE_CBR : null
    if (text == null) throw new Error('неожиданный адрес: ' + url)
    const bytes = new TextEncoder().encode(text)
    return {
      ok: true,
      headers: {
        get: (name) => (name.toLowerCase() === 'content-length' ? String(bytes.byteLength) : null),
      },
      async arrayBuffer() {
        return bytes
      },
    }
  }
  return { state, fetchImpl }
}

function createHarness() {
  const routes = []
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
      async listSessions() {
        return []
      },
      async readTitleSnapshots() {
        return []
      },
      async readSession() {
        return { session: {}, events: [] }
      },
    },
  }
  apply(ctx)
  assert.equal(routes.length, 1)
  function get(url) {
    return new Promise((resolve) => {
      const res = {
        writeHead(status, headers) {
          this.status = status
          this.headers = headers
        },
        end(body) {
          resolve({ response: { status: this.status, headers: this.headers }, payload: body ? JSON.parse(body) : null })
        },
      }
      routes[0].handler({ method: 'GET', url }, res)
    })
  }
  return { get, warnings }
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

function proPeakGroups() {
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  return {
    'deepseek-v4-pro': {
      peak: { ...zero, input: 1000000, output: 1000000 },
      offPeak: zero,
    },
  }
}

test('неполная модель без прошлых тарифов получает встроенные цены', async () => {
  const { fetchImpl } = createFetchStub(pricingMarkdown({ proMissing: true }))
  const plugin = createHarness()
  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(payload.pricing.live, true)
    assert.equal(payload.pricing.partial, true)
    assert.deepEqual(payload.pricing.skippedModels, ['deepseek-v4-pro'])
    assert.equal(payload.pricing.priceSources['deepseek-v4-pro'], 'baseline')
    const pro = payload.pricing.models['deepseek-v4-pro']
    assert.equal(pro.priceSource, 'baseline')
    assert.deepEqual(pro.cacheHit, BASELINE_PRICING.models['deepseek-v4-pro'].cacheHit)
    assert.deepEqual(pro.cacheMiss, BASELINE_PRICING.models['deepseek-v4-pro'].cacheMiss)
    assert.deepEqual(pro.output, BASELINE_PRICING.models['deepseek-v4-pro'].output)
    const flash = payload.pricing.models['deepseek-flash']
    assert.equal(flash.cacheMiss.peak, 0.6)

    const cost = clientHelpers.costOfUsage(proPeakGroups(), payload.pricing, payload.rate.usdRub)
    assert.deepEqual(cost.missing, [])
    assert.equal(Number(cost.rub.toFixed(2)), 440.14)
    const warning = clientHelpers.pricingFallbackText(payload.pricing)
    assert.ok(warning.includes('Тарифы deepseek-v4-pro не разобраны, использованы встроенные'))
  })
})

test('неполная модель использует последние успешно полученные цены', async () => {
  const originalNow = Date.now
  let fakeNow = Date.UTC(2026, 11, 20, 2, 0, 0)
  Date.now = () => fakeNow
  try {
    const { state, fetchImpl } = createFetchStub(pricingMarkdown())
    const plugin = createHarness()
    await withFetch(fetchImpl, async () => {
      const first = await plugin.get('/expenses-panel/data?rates=1')
      const livePro = first.payload.pricing.models['deepseek-v4-pro']
      assert.equal(livePro.cacheMiss.peak, 1.4)
      assert.equal(livePro.output.peak, 4.2)

      state.pricing = pricingMarkdown({ proMissing: true })
      fakeNow += FORCED_RATES_MIN_INTERVAL_MS + 1
      const second = await plugin.get('/expenses-panel/data?rates=1')
      assert.equal(second.payload.pricing.live, true)
      assert.equal(second.payload.pricing.partial, true)
      assert.deepEqual(second.payload.pricing.skippedModels, ['deepseek-v4-pro'])
      assert.equal(second.payload.pricing.priceSources['deepseek-v4-pro'], 'lastKnown')
      const pro = second.payload.pricing.models['deepseek-v4-pro']
      assert.equal(pro.priceSource, 'lastKnown')
      assert.deepEqual(pro.cacheHit, livePro.cacheHit)
      assert.deepEqual(pro.cacheMiss, livePro.cacheMiss)
      assert.deepEqual(pro.output, livePro.output)

      const cost = clientHelpers.costOfUsage(proPeakGroups(), second.payload.pricing, second.payload.rate.usdRub)
      const expected = (livePro.cacheMiss.peak + livePro.output.peak) * second.payload.rate.usdRub
      assert.ok(Math.abs(cost.rub - expected) < 1e-9)
      assert.equal(Number(cost.rub.toFixed(2)), 466.82)
      const warning = clientHelpers.pricingFallbackText(second.payload.pricing)
      assert.ok(warning.includes('Тарифы deepseek-v4-pro не разобраны, использованы последние полученные'))
    })
  } finally {
    Date.now = originalNow
  }
})

test('если ни одна модель не полна, тарифы остаются резервными с ошибкой парсера', async () => {
  const withoutPeak = pricingMarkdown()
    .split('\n')
    .filter((line) => !line.includes('| PEAK |'))
    .join('\n')
  const { fetchImpl } = createFetchStub(withoutPeak)
  const plugin = createHarness()
  await withFetch(fetchImpl, async () => {
    const { payload } = await plugin.get('/expenses-panel/data?rates=1')
    assert.equal(payload.pricing.live, false)
    assert.match(payload.pricing.error, /не хватает цены .*peak/)
    assert.deepEqual(
      payload.pricing.models['deepseek-v4-pro'].cacheMiss,
      BASELINE_PRICING.models['deepseek-v4-pro'].cacheMiss,
    )
  })
})
