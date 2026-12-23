/**
 * Браузерный микробенчмарк стенда с синтетическими сессиями.
 *
 * Запуск: node scripts/bench-ui.mjs [--sizes 100,1000,10000]
 * Требуется Playwright (в CI он ставится отдельно); это не живой Harness.
 */

import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const playwrightPath = process.env.PLAYWRIGHT_PATH
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_PATH)).href
  : 'playwright'
const playwright = await import(playwrightPath)
const edgePath =
  process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const launchOptions = { headless: true, args: ['--no-sandbox'] }
if (existsSync(edgePath)) launchOptions.executablePath = edgePath

const args = process.argv.slice(2)
function argValue(name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : null
}
const sizes = (argValue('--sizes') || '100,1000,10000')
  .split(',')
  .map((value) => Number(value))
  .filter((value) => Number.isFinite(value) && value > 0)
const runs = Math.max(1, Number(argValue('--runs') || 3) || 3)

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}
const server = createServer((req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost')
    const file = resolve(root, '.' + decodeURIComponent(url.pathname))
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': mime[extname(file)] || 'application/octet-stream' })
    res.end(readFileSync(file))
  } catch (error) {
    res.writeHead(500)
    res.end(String(error))
  }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const origin = 'http://127.0.0.1:' + server.address().port

function initPayloadScript(size) {
  let stored
  Object.defineProperty(window, '__MOCK_PAYLOAD__', {
    configurable: true,
    get() {
      return stored
    },
    set(value) {
      const startedAt = performance.now()
      if (value && Array.isArray(value.sessions) && value.sessions.length) {
        const template = value.sessions[0]
        const day = 24 * 60 * 60 * 1000
        const now = Date.now()
        const sessions = new Array(size)
        for (let index = 0; index < size; index += 1) {
          const factor = 1 + (index % 97) / 100
          const models = {}
          for (const [model, rates] of Object.entries(template.models || {})) {
            const next = {}
            for (const rate of ['peak', 'offPeak']) {
              const source = (rates && rates[rate]) || { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
              next[rate] = {
                input: Math.round((source.input || 0) * factor),
                cacheRead: Math.round((source.cacheRead || 0) * factor),
                cacheWrite: Math.round((source.cacheWrite || 0) * factor),
                output: Math.round((source.output || 0) * factor),
              }
            }
            models[model] = next
          }
          const modelNames = Object.keys(models)
          const lastActive = now - (index % 45) * day - (index % 23) * 60000
          sessions[index] = {
            ...template,
            id: 'bench-' + index,
            title: 'Bench session ' + index + ' project ' + (index % 10),
            folder: 'project-' + (index % 10),
            createdAt: now - (index % 60) * day,
            lastActiveAt: lastActive,
            models,
            modelNames,
            input: models[modelNames[0]]?.peak.input || 0,
            output: models[modelNames[0]]?.peak.output || 0,
            requests: 1 + (index % 20),
            toolCalls: index % 7,
            error: null,
            skippedUsage: 0,
            today: { ...template.today, models },
          }
        }
        stored = { ...value, sessions, skippedUsage: 0 }
      } else {
        stored = value
      }
      window.__benchGeneratedAt = performance.now()
      window.__benchGenerationMs = window.__benchGeneratedAt - startedAt
    },
  })
}

const browser = await playwright.chromium.launch(launchOptions)
const report = {
  environment: {
    node: process.version,
    sizes,
    runs,
    generatedAt: new Date().toISOString(),
    note: 'Synthetic stand + local browser; not the live Harness profile.',
  },
  scenarios: [],
}

function stats(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (!sorted.length) return null
  const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
  return {
    median: Number(sorted[Math.floor(sorted.length / 2)].toFixed(2)),
    p95: Number(p95.toFixed(2)),
  }
}

async function measureOne(size) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(180000)
  await page.addInitScript(initPayloadScript, size)
  const started = performance.now()
  await page.goto(`${origin}/docs/stand/index.html?state=data&theme=light`, { waitUntil: 'load' })
  await page.waitForFunction(
    (count) => document.querySelectorAll('.dxp-table:not(.dxp-model-table) tbody tr').length >= count,
    Math.min(size, 200),
  )
  const wallMs = performance.now() - started
  const metrics = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.dxp-table:not(.dxp-model-table) tbody tr'))
    return {
      reactRenderMs: performance.now() - window.__benchGeneratedAt,
      generationMs: window.__benchGenerationMs,
      domNodes: document.getElementsByTagName('*').length,
      rows: rows.length,
      totalRows: (() => {
        const target = Array.from(document.querySelectorAll('.dxp-toolbar .dxp-btn')).find((el) => /Скачать CSV/.test(el.textContent || ''))
        const match = target ? /(\d+)/.exec(target.textContent || '') : null
        return match ? Number(match[1]) : rows.length
      })(),
      htmlLength: document.documentElement.outerHTML.length,
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1024 / 1024 : null,
      hasShowMore: Boolean(document.querySelector('.dxp-show-more button')),
    }
  })

  const sortCost = await page.evaluate(async () => {
    const button = Array.from(document.querySelectorAll('.dxp-sort-btn')).find((el) =>
      el.textContent.includes('Стоимость'),
    )
    if (!button) throw new Error('sort button not found')
    const before = document.querySelector('.dxp-session-name')?.textContent
    const started = performance.now()
    button.click()
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      await new Promise((resolve) => requestAnimationFrame(resolve))
      const after = document.querySelector('.dxp-session-name')?.textContent
      if (after !== before) return performance.now() - started
    }
    throw new Error('sort did not change first row')
  })
  const afterSortMetrics = await page.evaluate(() => ({
    rows: document.querySelectorAll('.dxp-table:not(.dxp-model-table) tbody tr').length,
    domNodes: document.getElementsByTagName('*').length,
    heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1024 / 1024 : null,
  }))
  let revealAllMs = null
  let afterReveal = null
  if (metrics.hasShowMore) {
    revealAllMs = await page.evaluate(async () => {
      const started = performance.now()
      while (document.querySelector('.dxp-show-more button')) {
        document.querySelector('.dxp-show-more button').click()
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
      return performance.now() - started
    })
    afterReveal = await page.evaluate(() => ({
      rows: document.querySelectorAll('.dxp-table:not(.dxp-model-table) tbody tr').length,
      domNodes: document.getElementsByTagName('*').length,
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1024 / 1024 : null,
    }))
  }
  await page.close()
  return {
    initialLoadMs: wallMs,
    ...metrics,
    sortCostMs: sortCost,
    revealAllMs,
    afterSort: afterSortMetrics,
    afterReveal,
  }
}

try {
  for (const size of sizes) {
    const samples = []
    for (let run = 0; run < runs; run += 1) samples.push(await measureOne(size))
    const keys = ['initialLoadMs', 'reactRenderMs', 'generationMs', 'domNodes', 'rows', 'totalRows', 'htmlLength', 'heapMB', 'sortCostMs', 'revealAllMs']
    const summary = { size, runs, hasShowMore: samples[0].hasShowMore }
    for (const key of keys) summary[key] = stats(samples.map((sample) => sample[key]))
    summary.afterSort = {
      rows: stats(samples.map((sample) => sample.afterSort.rows)),
      domNodes: stats(samples.map((sample) => sample.afterSort.domNodes)),
      heapMB: stats(samples.map((sample) => sample.afterSort.heapMB)),
    }
    summary.afterReveal = samples[0].afterReveal
      ? {
          rows: stats(samples.map((sample) => sample.afterReveal.rows)),
          domNodes: stats(samples.map((sample) => sample.afterReveal.domNodes)),
          heapMB: stats(samples.map((sample) => sample.afterReveal.heapMB)),
        }
      : null
    report.scenarios.push(summary)
  }
} finally {
  await browser.close()
  server.close()
}

console.log(JSON.stringify(report, null, 2))
