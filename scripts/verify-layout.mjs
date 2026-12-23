import { createServer } from 'node:http'
import { mkdirSync, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const playwrightSpecifier = process.env.PLAYWRIGHT_PATH
  ? pathToFileURL(resolve(process.env.PLAYWRIGHT_PATH)).href
  : 'playwright'
const playwright = await import(playwrightSpecifier)
const edgePath =
  process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const launchOptions = { headless: true, args: ['--no-sandbox'] }
if (existsSync(edgePath)) launchOptions.executablePath = edgePath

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

const widths = [360, 390, 768, 1280, 1920]
const themes = ['light', 'dark']
const states = ['data', 'loading', 'error', 'empty']
const failures = []

function check(condition, message) {
  if (!condition) failures.push(message)
}

async function openPage(browser, state, theme, width, height = 900) {
  const page = await browser.newPage({ viewport: { width, height } })
  await page.goto(`${origin}/docs/stand/index.html?state=${state}&theme=${theme}`, {
    waitUntil: 'load',
  })
  if (state === 'data') {
    await page.waitForSelector('.dxp-table:not(.dxp-model-table) tbody tr')
  } else if (state === 'loading') {
    await page.waitForFunction(() => document.body.innerText.includes('Считаем сессии'))
  } else if (state === 'error') {
    await page.waitForSelector('.dxp-banner')
  } else if (state === 'empty') {
    await page.waitForFunction(() => document.body.innerText.includes('Сессий пока нет'))
  }
  return page
}

const browser = await playwright.chromium.launch(launchOptions)
const screenshots = process.env.SCREENSHOTS === '1'
if (screenshots) mkdirSync(join(root, 'docs', 'screenshots'), { recursive: true })

try {
  for (const state of states) {
    for (const theme of themes) {
      for (const width of widths) {
        const page = await openPage(browser, state, theme, width)
        if (screenshots) {
          await page.screenshot({
            path: join(root, 'docs', 'screenshots', `${state}-${theme}-${width}.png`),
          })
        }
        if (state === 'data') {
          const metrics = await page.evaluate(() =>
            Array.from(document.querySelectorAll('.dxp-metric-label')).map((el) => {
              const style = getComputedStyle(el)
              return {
                text: el.textContent,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                whiteSpace: style.whiteSpace,
                textOverflow: style.textOverflow,
              }
            }),
          )
          check(metrics.length > 0, `B1: нет метрик при ${theme}/${width}`)
          for (const metric of metrics) {
            check(
              metric.scrollWidth <= metric.clientWidth + 1 &&
                metric.scrollHeight <= metric.clientHeight + 1 &&
                metric.whiteSpace !== 'nowrap' &&
                metric.textOverflow !== 'ellipsis',
              `B1: подпись «${metric.text}» обрезается при ${theme}/${width}: ${JSON.stringify(metric)}`,
            )
          }

          const bodyOverflow = await page.evaluate(() => {
            const body = document.querySelector('.dxp-body')
            return { scrollWidth: body.scrollWidth, clientWidth: body.clientWidth }
          })
          if ([360, 390, 768].includes(width)) {
            check(
              bodyOverflow.scrollWidth <= bodyOverflow.clientWidth,
              `B2: .dxp-body переполнен при ${theme}/${width}: ${JSON.stringify(bodyOverflow)}`,
            )
          }

          if (width <= 640) {
            const costVisible = await page.evaluate(() => {
              const body = document.querySelector('.dxp-body').getBoundingClientRect()
              const cost = document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr .dxp-cost')
              if (!cost) return false
              const rect = cost.getBoundingClientRect()
              return rect.left >= body.left - 1 && rect.right <= body.right + 1
            })
            check(costVisible, `B2: стоимость не видна без прокрутки при ${theme}/${width}`)

            const mobileOrder = await page.evaluate(() => {
              const row = document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr')
              if (!row) return []
              return Array.from(row.querySelectorAll('td'))
                .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
                .map((cell) => cell.className)
            })
            check(
              mobileOrder.length > 0 &&
                mobileOrder[0].includes('dxp-cell-session') &&
                mobileOrder[1].includes('dxp-cost'),
              `B2: на ${theme}/${width} стоимость должна идти сразу после названия сессии: ${JSON.stringify(mobileOrder)}`,
            )
          }

          const numericHeaders = await page.evaluate(() =>
            Array.from(document.querySelectorAll('.dxp-table th.dxp-th-num')).map((el) => ({
              text: el.textContent,
              align: getComputedStyle(el).textAlign,
            })),
          )
          check(numericHeaders.length > 0, `B3: нет числовых заголовков при ${theme}/${width}`)
          for (const header of numericHeaders) {
            check(header.align === 'right', `B3: заголовок «${header.text}» выровнен ${header.align} при ${theme}/${width}`)
          }

          const sortSemantics = await page.evaluate(() => ({
            buttons: document.querySelectorAll('.dxp-sort-btn').length,
            ariaSorts: Array.from(document.querySelectorAll('.dxp-table th[aria-sort]')).map(
              (el) => el.getAttribute('aria-sort'),
            ),
          }))
          check(sortSemantics.buttons >= 6, `Доступность: кнопки сортировки не найдены при ${theme}/${width}`)
          check(
            sortSemantics.ariaSorts.length > 0 &&
              sortSemantics.ariaSorts.every((value) =>
                ['ascending', 'descending', 'none'].includes(value),
              ),
            `Доступность: некорректный aria-sort при ${theme}/${width}`,
          )

          const summaryLabels = await page.evaluate(() =>
            Array.from(document.querySelectorAll('.dxp-model-table th')).map((el) => el.textContent.trim()),
          )
          check(
            summaryLabels.includes('Пик, ₽') && summaryLabels.includes('Непик, ₽'),
            `B5: подписи столбцов сводки не найдены при ${theme}/${width}: ${JSON.stringify(summaryLabels)}`,
          )

          if (width === 1280) {
            const top = await page.evaluate(() => {
              const row = document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr')
              return row ? row.getBoundingClientRect().top : null
            })
            check(top !== null && top < 700, `B4: первая строка таблицы на ${top}px при ${theme}/1280`)
          }
        }
        await page.close()
      }
    }
  }

  const interactionPage = await openPage(browser, 'data', 'light', 1280)
  const sortButton = interactionPage.locator('.dxp-sort-btn', { hasText: 'Стоимость' }).first()
  await sortButton.click()
  const ariaAfterFirst = await sortButton.locator('xpath=ancestor::th').getAttribute('aria-sort')
  check(ariaAfterFirst === 'descending', `Сортировка: ожидался descending, получено ${ariaAfterFirst}`)
  await sortButton.click()
  const ariaAfterSecond = await sortButton.locator('xpath=ancestor::th').getAttribute('aria-sort')
  check(ariaAfterSecond === 'ascending', `Сортировка: ожидался ascending, получено ${ariaAfterSecond}`)
  await interactionPage.keyboard.press('Tab')
  await interactionPage.keyboard.press('Shift+Tab')
  const focusOutline = await interactionPage.evaluate(() => {
    const style = getComputedStyle(document.activeElement)
    return { style: style.outlineStyle, width: style.outlineWidth }
  })
  check(
    focusOutline.style !== 'none' && focusOutline.width !== '0px',
    `Доступность: клавиатурный фокус сортировки не виден: ${JSON.stringify(focusOutline)}`,
  )
  await interactionPage.close()
} finally {
  await browser.close()
  server.close()
}

if (failures.length) {
  console.error('LAYOUT FAILURES:')
  for (const failure of failures) console.error('- ' + failure)
  process.exit(1)
}
console.log('OK: layout checks passed for ' + widths.join(', ') + ' px, both themes, all states')
if (screenshots) console.log('Screenshots: docs/screenshots (40 files)')
