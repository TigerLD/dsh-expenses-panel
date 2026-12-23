/**
 * Воспроизводимый микробенчмарк горячих операций плагина.
 *
 * Запуск: node --expose-gc scripts/bench.mjs [--sizes 100,1000,10000]
 * Данные синтетические; это не измерение реального Harness или браузера.
 */

import { performance } from 'node:perf_hooks'
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
function argValue(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : null
}

const sizes = (argValue('--sizes') || '100,1000,10000')
  .split(',')
  .map((value) => Number(value))
  .filter((value) => Number.isFinite(value) && value > 0)

const { foldSession } = await import('../session-utils.js')
const { BASELINE_PRICING } = await import('../constants.js')
const { apply } = await import('../index.js')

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
const plugin = captured.factory((name) => {
  if (name !== 'react') throw new Error('unknown require: ' + name)
  return ReactStub
})
const helpers = plugin.__test

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0)

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const index = (q) => Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))
  const median = sorted.length % 2
    ? sorted[(sorted.length - 1) / 2]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
  return {
    median: Number(median.toFixed(3)),
    p95: Number(sorted[index(0.95)].toFixed(3)),
    min: Number(sorted[0].toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
  }
}

function measure(label, operation, options = {}) {
  const runs = options.runs || 7
  const warmups = options.warmups || 2
  const inner = options.inner || 1
  const gc = global.gc
  for (let index = 0; index < warmups; index += 1) operation()
  if (gc) gc()
  const memoryBefore = process.memoryUsage().heapUsed
  const samples = []
  let last
  for (let run = 0; run < runs; run += 1) {
    gc?.()
    const start = performance.now()
    for (let repeat = 0; repeat < inner; repeat += 1) last = operation()
    samples.push((performance.now() - start) / inner)
  }
  if (gc) gc()
  const memoryAfter = process.memoryUsage().heapUsed
  return {
    label,
    unit: 'ms/operation',
    runs,
    warmups,
    inner,
    ...stats(samples),
    heapDeltaMB: Number(((memoryAfter - memoryBefore) / 1024 / 1024).toFixed(2)),
    checksum: checksum(last),
  }
}

function checksum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : null
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.length === 0 ? 0 : value.length + checksum(value[0]) / 1e9
  if (value && typeof value === 'object') {
    return Object.keys(value).length === 0 ? 0 : Object.keys(value).length
  }
  return null
}

async function measureAsync(label, operation, options = {}) {
  const runs = options.runs || 5
  const warmups = options.warmups || 1
  const gc = global.gc
  for (let index = 0; index < warmups; index += 1) await operation()
  if (gc) gc()
  const samples = []
  let last
  for (let run = 0; run < runs; run += 1) {
    gc?.()
    const start = performance.now()
    last = await operation()
    samples.push(performance.now() - start)
  }
  if (gc) gc()
  return { label, unit: 'ms/operation', runs, warmups, inner: 1, ...stats(samples), checksum: checksum(last) }
}

function usage(seed) {
  return {
    inputTokens: 100 + (seed % 97) * 37,
    cacheReadTokens: (seed % 53) * 211,
    cacheWriteTokens: (seed % 7) * 13,
    outputTokens: 20 + (seed % 41) * 19,
  }
}

function makeServerDataset(sessionCount, eventsPerSession) {
  const sessions = []
  const start = NOW - 40 * DAY
  for (let sessionIndex = 0; sessionIndex < sessionCount; sessionIndex += 1) {
    const id = 'session-' + sessionIndex
    const createdAt = start + (sessionIndex % 40) * DAY + sessionIndex * 1000
    const events = []
    for (let eventIndex = 0; eventIndex < eventsPerSession; eventIndex += 1) {
      const time = createdAt + eventIndex * 1000
      if (eventIndex === 0) {
        events.push({
          type: 'request/context',
          time,
          data: { provider: 'deepseek-account', model: 'deepseek-flash' },
        })
      }
      if (eventIndex % 11 === 0) {
        events.push({ type: 'tool/call', time, data: { name: 'bash', arguments: '{}' } })
      } else if (eventIndex % 17 === 0) {
        events.push({
          type: 'assistant/attempt',
          time,
          data: { turn: 1, step: eventIndex, stream: [{ type: 'chunk', chunk: { type: 'finish' } }] },
        })
      } else {
        events.push({
          type: 'assistant/message',
          time,
          data: {
            turn: 1,
            step: eventIndex,
            message: {
              role: 'assistant',
              source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
              content: [],
            },
            usage: usage(sessionIndex * 1000 + eventIndex),
            stream: [],
          },
        })
      }
    }
    sessions.push({
      header: { id, createdAt, cwd: '/work/project-' + (sessionIndex % 10) },
      events,
    })
  }
  return sessions
}

function foldDataset(sessions) {
  const context = {
    todayStart: Date.UTC(2026, 11, 23),
    todayEnd: Date.UTC(2026, 11, 24),
    pricing: BASELINE_PRICING,
  }
  let checksumValue = 0
  for (let index = 0; index < sessions.length; index += 1) {
    const session = sessions[index]
    const row = foldSession(session.header, session.events, context)
    checksumValue += row.input + row.output + row.requests
  }
  return checksumValue
}

function makeClientRows(sessionCount) {
  const rows = []
  for (let index = 0; index < sessionCount; index += 1) {
    const pe = usage(index * 3)
    const op = usage(index * 3 + 1)
    const proPeak = usage(index * 5 + 2)
    const proOff = usage(index * 5 + 3)
    const modelGroups = {
      'deepseek-flash': {
        peak: { input: pe.inputTokens, cacheRead: pe.cacheReadTokens, cacheWrite: pe.cacheWriteTokens, output: pe.outputTokens },
        offPeak: { input: op.inputTokens, cacheRead: op.cacheReadTokens, cacheWrite: op.cacheWriteTokens, output: op.outputTokens },
      },
    }
    if (index % 3 === 0) {
      modelGroups['deepseek-v4-pro'] = {
        peak: { input: proPeak.inputTokens, cacheRead: proPeak.cacheReadTokens, cacheWrite: proPeak.cacheWriteTokens, output: proPeak.outputTokens },
        offPeak: { input: proOff.inputTokens, cacheRead: proOff.cacheReadTokens, cacheWrite: proOff.cacheWriteTokens, output: proOff.outputTokens },
      }
    }
    rows.push({
      id: 'session-' + index,
      title: 'Session ' + index + ' project ' + (index % 10),
      folder: 'project-' + (index % 10),
      modelNames: Object.keys(modelGroups),
      createdAt: NOW - (index % 60) * DAY,
      lastActiveAt: NOW - (index % 45) * DAY,
      input: pe.inputTokens + op.inputTokens,
      cacheRead: pe.cacheReadTokens + op.cacheReadTokens,
      cacheWrite: pe.cacheWriteTokens + op.cacheWriteTokens,
      output: pe.outputTokens + op.outputTokens,
      requests: 1 + (index % 20),
      toolCalls: index % 7,
      skippedUsage: 0,
      error: null,
      models: modelGroups,
      today: {
        input: pe.inputTokens,
        cacheRead: pe.cacheReadTokens,
        cacheWrite: pe.cacheWriteTokens,
        output: pe.outputTokens,
        requests: index % 5,
        toolCalls: index % 3,
        models: { 'deepseek-flash': modelGroups['deepseek-flash'] },
      },
    })
  }
  return rows
}

function runClientBenchmarks() {
  const output = []
  for (const size of sizes) {
    const rows = makeClientRows(size)
    const inner = size <= 100 ? 10 : size <= 1000 ? 3 : 1
    output.push(measure(`client.sortRows(cost) n=${size}`, () =>
      helpers.sortRows(rows, 'cost', 'desc', BASELINE_PRICING, 80), { inner }))
    output.push(measure(`client.sortRows(date) n=${size}`, () =>
      helpers.sortRows(rows, 'date', 'desc', BASELINE_PRICING, 80), { inner }))
    output.push(measure(`client.filterRows(query+7d) n=${size}`, () =>
      helpers.filterRows(rows, { query: 'project 7', period: '7d', now: NOW, timeZone: 'UTC' }), { inner }))
    output.push(measure(`client.aggregateRows n=${size}`, () =>
      helpers.aggregateRows(rows, (row) => row), { inner }))
    output.push(measure(`client.modelSummaryForPeriod n=${size}`, () =>
      helpers.modelSummaryForPeriod(rows, { query: '', period: 'all', now: NOW, timeZone: 'UTC' }, BASELINE_PRICING, 80), { inner: Math.max(1, Math.floor(inner / 2)) }))
    output.push(measure(`client.buildVisibleCsv n=${size}`, () =>
      helpers.buildVisibleCsv(rows, { query: '', period: 'all', now: NOW, timeZone: 'UTC', sortKey: 'date', sortDir: 'desc' }, BASELINE_PRICING, 80), { inner: 1, runs: size <= 1000 ? 5 : 3 }))
  }
  return output
}

function runServerBenchmarks() {
  const output = []
  for (const size of sizes) {
    const eventsPerSession = 20
    const sessions = makeServerDataset(size, eventsPerSession)
    const totalEvents = size * eventsPerSession
    output.push(measure(`server.foldSession n=${size} events=${totalEvents}`, () => foldDataset(sessions), {
      inner: size <= 100 ? 5 : 1,
      runs: size <= 1000 ? 5 : 3,
    }))
  }
  const largeSessions = makeServerDataset(100, 1000)
  output.push(measure(`server.foldSession 100x1000 events=100000`, () => foldDataset(largeSessions), {
    inner: 1,
    runs: 3,
  }))
  return output
}

const SAMPLE_PRICING = readFileSync(new URL('../test/fixtures/pricing.md', import.meta.url), 'utf8')
const SAMPLE_CBR =
  '<ValCurs Date="16.12.2026"><Valute ID="R01235"><CharCode>USD</CharCode><Nominal>1</Nominal><Value>83,3603</Value></Valute></ValCurs>'

function createCollectRunner(sessions) {
  const routes = []
  const snapshots = new Map(sessions.map((session) => [session.header.id, session]))
  const records = sessions.map((session) => ({ header: session.header, live: false }))
  const ctx = {
    logger: { warn() {} },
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
        return records
      },
      async readTitleSnapshots(ids) {
        return ids.map((id) => ({
          sessionId: id,
          status: 'fulfilled',
          value: { title: { title: 'Session ' + id } },
        }))
      },
      async readSession(id) {
        const session = snapshots.get(id)
        return { session: session.header, inheritedEventCount: 0, events: session.events }
      },
    },
  }
  apply(ctx)
  return function request(url) {
    return new Promise((resolve, reject) => {
      const res = {
        writeHead(status) {
          this.status = status
        },
        end(body) {
          resolve({ status: this.status, body })
        },
      }
      Promise.resolve(routes[0].handler({ method: 'GET', url }, res)).catch(reject)
    })
  }
}

async function measureCollect(sessions) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const text = String(url) === 'https://api-docs.deepseek.com/quick_start/pricing.md'
      ? SAMPLE_PRICING
      : String(url) === 'https://www.cbr.ru/scripts/XML_daily.asp'
        ? SAMPLE_CBR
        : null
    if (text == null) throw new Error('unexpected benchmark URL: ' + url)
    const bytes = Buffer.from(text)
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(bytes.length) : null) },
      async arrayBuffer() {
        return bytes
      },
    }
  }
  try {
    const cold = await measureAsync(
      `server.collect(cold) n=${sessions.length}`,
      async () => {
        const request = createCollectRunner(sessions)
        const response = await request('/expenses-panel/data?rates=1')
        if (response.status !== 200) throw new Error('collect status ' + response.status)
        return response.body.length
      },
      { runs: sessions.length <= 100 ? 3 : 2, warmups: 0 },
    )
    const warmRequest = createCollectRunner(sessions)
    await warmRequest('/expenses-panel/data?rates=1')
    const warm = await measureAsync(
      `server.collect(warm) n=${sessions.length}`,
      async () => {
        const response = await warmRequest('/expenses-panel/data')
        if (response.status !== 200) throw new Error('collect status ' + response.status)
        return response.body.length
      },
      { runs: 3, warmups: 1 },
    )
    return [cold, warm]
  } finally {
    globalThis.fetch = originalFetch
  }
}

const serverCollect = []
for (const size of sizes) {
  serverCollect.push(...await measureCollect(makeServerDataset(size, 20)))
}

const report = {
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    sizes,
    generatedAt: new Date().toISOString(),
    note: 'Synthetic Node.js microbenchmark; not a measurement of real Harness or browser UI.',
  },
  server: runServerBenchmarks(),
  serverCollect,
  client: runClientBenchmarks(),
}

console.log(JSON.stringify(report, null, 2))
