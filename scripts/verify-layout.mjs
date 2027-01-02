import { createServer } from 'node:http'
import { mkdirSync, existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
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
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': mime[extname(file)] || 'application/octet-stream' })
    res.end(readFileSync(file))
  } catch (error) {
    res.writeHead(500)
    res.end('internal error')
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
  if (['data', 'pricing-error', 'rate-fallback', 'retry-success', 'schedule-fallback'].includes(state)) {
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
        check(
          (await page.locator('.dxp-source-warning').count()) === 0,
          `Источники: в состоянии ${state} не должно быть предупреждения об ошибке источников`,
        )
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

          if (width <= 1000) {
            const mobileOrder = await page.evaluate(() => {
              const row = document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr')
              if (!row) return null
              const session = row.querySelector('.dxp-cell-session')
              const mobileCost = row.querySelector('.dxp-mobile-cost')
              const costCell = row.querySelector('td.dxp-cost')
              const dateCell = row.querySelector('td[data-label]')
              if (!session || !mobileCost || !costCell || !dateCell) return null
              const mobileRect = mobileCost.getBoundingClientRect()
              const dateRect = dateCell.getBoundingClientRect()
              const dateText = dateCell.innerText.trim().split('\n')[0]
              const text = row.innerText
              return {
                costInSession: session.contains(mobileCost),
                costCellHidden: getComputedStyle(costCell).display === 'none',
                cssOrders: Array.from(row.querySelectorAll('td')).map(
                  (cell) => getComputedStyle(cell).order,
                ),
                visualCostBeforeDate: mobileRect.top <= dateRect.top,
                domTextOrder:
                  text.indexOf('Стоимость') >= 0 &&
                  text.indexOf('Стоимость') < text.indexOf(dateText),
              }
            })
            check(
              mobileOrder &&
                mobileOrder.costInSession &&
                mobileOrder.costCellHidden &&
                mobileOrder.cssOrders.every((value) => value === '0') &&
                mobileOrder.visualCostBeforeDate &&
                mobileOrder.domTextOrder,
              `Доступность: порядок карточки не совпадает с DOM при ${theme}/${width}: ${JSON.stringify(mobileOrder)}`,
            )
          }

          if (width <= 640) {
            const costVisible = await page.evaluate(() => {
              const body = document.querySelector('.dxp-body').getBoundingClientRect()
              const cost = document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr .dxp-mobile-cost')
              if (!cost) return false
              const rect = cost.getBoundingClientRect()
              return rect.left >= body.left - 1 && rect.right <= body.right + 1
            })
            check(costVisible, `B2: стоимость не видна без прокрутки при ${theme}/${width}`)
          }

          if (width === 360) {
            const row = page.locator('.dxp-table:not(.dxp-model-table) tbody tr').first()
            const snapshot = await row.ariaSnapshot()
            const cellLines = snapshot
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line.startsWith('- cell'))
            check(
              snapshot.includes('Очень длинное название'),
              `Доступность: название сессии отсутствует в accessible tree при ${theme}/${width}`,
            )
            for (const label of ['Дата', 'Вход', 'Выход', 'Запросы', 'Инструменты', 'Стоимость']) {
              check(
                cellLines.some((line) => line.includes(label)),
                `Доступность: нет подписи «${label}» в accessible tree при ${theme}/${width}`,
              )
            }
            check(
              cellLines.filter((line) => line.includes('Стоимость')).length === 1,
              `Доступность: стоимость повторяется в accessible tree при ${theme}/${width}`,
            )
          }

          if (width === 1280) {
            const desktopSemantics = await page.evaluate(() => {
              const table = document.querySelector('.dxp-table:not(.dxp-model-table)')
              const mobileCost = document.querySelector('.dxp-mobile-cost')
              const costCell = document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr td.dxp-cost')
              return {
                tableDisplay: table ? getComputedStyle(table).display : '',
                mobileCostDisplay: mobileCost ? getComputedStyle(mobileCost).display : '',
                costCellDisplay: costCell ? getComputedStyle(costCell).display : '',
              }
            })
            check(
              desktopSemantics.tableDisplay === 'table' &&
                desktopSemantics.mobileCostDisplay === 'none' &&
                desktopSemantics.costCellDisplay !== 'none',
              `Доступность: нарушена семантика десктопной таблицы при ${theme}/${width}: ${JSON.stringify(desktopSemantics)}`,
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

  for (const modelWidth of [360, 390]) {
    const modelPage = await openPage(browser, 'data', 'light', modelWidth)
    const modelMetrics = await modelPage.evaluate(() => {
      const wrapper = document.querySelector('.dxp-model-section .dxp-table-scroll')
      const cards = Array.from(document.querySelectorAll('.dxp-model-section .dxp-model-card'))
      return {
        scrollWidth: wrapper ? wrapper.scrollWidth : null,
        clientWidth: wrapper ? wrapper.clientWidth : null,
        cards: cards.map((card) => {
          const cost = card.querySelector('.dxp-model-card-cost')
          const rect = cost ? cost.getBoundingClientRect() : null
          return {
            name: card.querySelector('.dxp-model-card-name')?.textContent || '',
            cost: cost?.textContent || '',
            costVisible: Boolean(cost && cost.offsetParent !== null && rect && rect.width > 0 && rect.height > 0),
            costInViewport: Boolean(rect && rect.left >= 0 && rect.right <= window.innerWidth + 1),
            facts: Array.from(card.querySelectorAll('.dxp-model-card-fact-label')).map((el) => el.textContent),
          }
        }),
      }
    })
    check(
      modelMetrics.scrollWidth !== null && modelMetrics.scrollWidth <= modelMetrics.clientWidth + 1,
      `Расходы по моделям: обёртка прокручивается на ${modelWidth}px: ${JSON.stringify(modelMetrics)}`,
    )
    check(
      modelMetrics.cards.length > 0,
      `Расходы по моделям: мобильные карточки не найдены на ${modelWidth}px`,
    )
    check(
      modelMetrics.cards.every((card) => card.costVisible && card.costInViewport),
      `Расходы по моделям: стоимость модели не видна без прокрутки на ${modelWidth}px: ${JSON.stringify(modelMetrics.cards)}`,
    )
    check(
      modelMetrics.cards.every((card) =>
        JSON.stringify(card.facts) === JSON.stringify(['Вход', 'Выход', 'Пик, ₽', 'Непик, ₽']),
      ),
      `Расходы по моделям: порядок полей карточки не совпадает с визуальным на ${modelWidth}px: ${JSON.stringify(modelMetrics.cards[0]?.facts)}`,
    )
    await modelPage.close()
  }

  const successPage = await openPage(browser, 'data', 'light', 1280)
  check(
    (await successPage.locator('.dxp-source-warning').count()) === 0,
    'Источники: при успешном обновлении предупреждение не должно показываться',
  )
  await successPage.close()

  for (const scenario of [
    {
      state: 'pricing-error',
      expected: ['тарифы DeepSeek', 'последние данные'],
      forbidden: ['курс ЦБ', 'встроенные значения'],
    },
    {
      state: 'rate-fallback',
      expected: ['курс ЦБ', 'встроенные значения'],
      forbidden: ['тарифы DeepSeek', 'последние данные'],
    },
    {
      state: 'schedule-fallback',
      expected: ['Расписание пиковых часов', 'встроенные'],
      forbidden: ['тарифы DeepSeek', 'курс ЦБ', 'Не удалось'],
    },
  ]) {
    for (const theme of themes) {
      for (const width of [360, 1280]) {
        const page = await openPage(browser, scenario.state, theme, width)
        const info = await page.evaluate(() => {
          const warning = document.querySelector('.dxp-source-warning')
          const table = document.querySelector('.dxp-table:not(.dxp-model-table)')
          const cards = document.querySelector('.dxp-cards')
          const cost = document.querySelector('.dxp-metric-cost .dxp-metric-value')
          return {
            warningCount: document.querySelectorAll('.dxp-source-warning').length,
            warningText: warning ? warning.textContent : '',
            warningTop: warning ? warning.getBoundingClientRect().top : null,
            tableTop: table ? table.getBoundingClientRect().top : null,
            cardsTop: cards ? cards.getBoundingClientRect().top : null,
            duplicateInSources: document.querySelectorAll('.dxp-rates-error').length,
            costText: cost ? cost.textContent : '',
          }
        })
        check(
          info.warningCount === 1,
          `${scenario.state}/${theme}/${width}: ожидалось одно предупреждение`,
        )
        for (const part of scenario.expected) {
          check(
            info.warningText.includes(part),
            `${scenario.state}/${theme}/${width}: в предупреждении нет «${part}»`,
          )
        }
        for (const part of scenario.forbidden) {
          check(
            !info.warningText.includes(part),
            `${scenario.state}/${theme}/${width}: предупреждение содержит лишнее «${part}»`,
          )
        }
        check(
          !info.warningText.includes('невозможно'),
          `${scenario.state}/${theme}/${width}: ложное сообщение о невозможности расчёта`,
        )
        check(
          info.warningTop !== null &&
            info.tableTop !== null &&
            info.cardsTop !== null &&
            info.warningTop < info.tableTop &&
            info.warningTop < info.cardsTop,
          `${scenario.state}/${theme}/${width}: предупреждение должно быть выше таблицы и карточек: ${JSON.stringify(info)}`,
        )
        check(
          info.duplicateInSources === 0,
          `${scenario.state}/${theme}/${width}: предупреждение дублируется в SourceInfo`,
        )
        check(
          info.costText && info.costText !== '—' && info.costText !== '—*',
          `${scenario.state}/${theme}/${width}: стоимость не рассчитана`,
        )
        await page.close()
      }
    }
  }

  const retryPage = await browser.newPage({ viewport: { width: 360, height: 900 } })
  await retryPage.goto(`${origin}/docs/stand/index.html?state=retry-success&theme=light`, {
    waitUntil: 'load',
  })
  await retryPage.waitForSelector('.dxp-source-warning')
  check(
    (await retryPage.locator('.dxp-source-warning').count()) === 1,
    'Повторное обновление: первое состояние должно показывать предупреждение',
  )
  await retryPage.waitForFunction(() => !document.querySelector('.dxp-source-warning'), null, {
    timeout: 6000,
  })
  check(
    (await retryPage.locator('.dxp-source-warning').count()) === 0,
    'Повторное обновление: успешное обновление должно убирать старое предупреждение',
  )
  await retryPage.close()

  async function sessionOrder(page) {
    return page.evaluate(() =>
      Array.from(
        document.querySelectorAll('.dxp-table:not(.dxp-model-table) tbody tr .dxp-session-name'),
      ).map((el) => el.textContent),
    )
  }

  const interactionPage = await openPage(browser, 'data', 'light', 1280)
  await interactionPage.locator('.dxp-toolbar button', { hasText: 'Скачать CSV' }).focus()
  const expectedSortLabels = ['Сессия', 'Дата', 'Вход', 'Выход', 'Запросы', 'Инструменты', 'Стоимость']
  const visitedSortLabels = []
  let activeSortText = ''
  for (let index = 0; index < 7; index += 1) {
    await interactionPage.keyboard.press('Tab')
    const active = await interactionPage.evaluate(() => {
      const el = document.activeElement
      const style = el ? getComputedStyle(el) : null
      return {
        text: el?.textContent?.trim() || '',
        isSort: Boolean(el && el.classList && el.classList.contains('dxp-sort-btn')),
        outlineStyle: style ? style.outlineStyle : '',
        outlineWidth: style ? style.outlineWidth : '',
        ariaSort: el?.closest('th')?.getAttribute('aria-sort') || null,
      }
    })
    if (!active.isSort) continue
    activeSortText = active.text
    visitedSortLabels.push(active.text.replace(/[▲▼]/g, '').trim())
    check(
      active.outlineStyle !== 'none' && active.outlineWidth !== '0px',
      `Доступность: клавиатурный фокус сортировки «${activeSortText}» не виден: ${JSON.stringify(active)}`,
    )
    const label = active.text.replace(/[▲▼]/g, '').trim()
    const beforeOrder = await sessionOrder(interactionPage)
    const enterDirection = label === 'Сессия' ? 'ascending' : 'descending'
    const spaceDirection = enterDirection === 'ascending' ? 'descending' : 'ascending'
    await interactionPage.keyboard.press('Enter')
    const ariaAfterEnter = await interactionPage.evaluate(() =>
      document.activeElement?.closest('th')?.getAttribute('aria-sort'),
    )
    const afterEnterOrder = await sessionOrder(interactionPage)
    check(
      ariaAfterEnter === enterDirection,
      `Сортировка «${label}»: Enter должен включать ${enterDirection}, получено ${ariaAfterEnter}`,
    )
    check(
      JSON.stringify(afterEnterOrder) !== JSON.stringify(beforeOrder),
      `Сортировка «${label}»: Enter не изменил порядок строк`,
    )
    await interactionPage.keyboard.press('Space')
    const ariaAfterSpace = await interactionPage.evaluate(() =>
      document.activeElement?.closest('th')?.getAttribute('aria-sort'),
    )
    const afterSpaceOrder = await sessionOrder(interactionPage)
    check(
      ariaAfterSpace === spaceDirection,
      `Сортировка «${label}»: Space должен переключать на ${spaceDirection}, получено ${ariaAfterSpace}`,
    )
    check(
      JSON.stringify(afterSpaceOrder) !== JSON.stringify(afterEnterOrder),
      `Сортировка «${label}»: Space не изменил порядок строк`,
    )
  }
  check(
    expectedSortLabels.every((label) => visitedSortLabels.includes(label)),
    `Доступность: не все заголовки сортировки достижимы с клавиатуры: ${JSON.stringify(visitedSortLabels)}`,
  )
  await interactionPage.close()

  const mousePage = await openPage(browser, 'data', 'light', 1280)
  const mouseBefore = await sessionOrder(mousePage)
  const mouseSortButton = mousePage.locator('.dxp-sort-btn', { hasText: 'Стоимость' }).first()
  await mouseSortButton.click()
  const mouseAfter = await sessionOrder(mousePage)
  const mouseAriaSort = await mouseSortButton
    .locator('xpath=ancestor::th')
    .getAttribute('aria-sort')
  check(
    mouseAriaSort === 'descending' && JSON.stringify(mouseAfter) !== JSON.stringify(mouseBefore),
    `Сортировка: мышиный клик не изменил порядок строк или aria-sort (${mouseAriaSort})`,
  )
  await mouseSortButton.click()
  const mouseAfterSecond = await sessionOrder(mousePage)
  const mouseAriaSortSecond = await mouseSortButton
    .locator('xpath=ancestor::th')
    .getAttribute('aria-sort')
  check(
    mouseAriaSortSecond === 'ascending' &&
      JSON.stringify(mouseAfterSecond) !== JSON.stringify(mouseAfter),
    `Сортировка: повторный мышиный клик не переключил направление или порядок (${mouseAriaSortSecond})`,
  )
  await mousePage.close()

  for (const mobileWidth of [360, 390]) {
    const mobilePage = await openPage(browser, 'data', 'light', mobileWidth)
    const mobileSort = mobilePage.locator('.dxp-mobile-sort')
    check(
      await mobileSort.isVisible(),
      `Сортировка: на ${mobileWidth} px нет доступных элементов сортировки`,
    )
    const mobileSelect = mobileSort.locator('select')
    const mobileDir = mobileSort.locator('.dxp-sort-dir')
    const beforeMobile = await sessionOrder(mobilePage)
    await mobileSelect.selectOption('cost')
    const afterMobileSelect = await sessionOrder(mobilePage)
    const mobileAriaDesc = await mobilePage.evaluate(() => {
      const th = Array.from(document.querySelectorAll('.dxp-sessions-table th')).find((el) =>
        el.textContent.includes('Стоимость'),
      )
      return th ? th.getAttribute('aria-sort') : null
    })
    check(
      JSON.stringify(afterMobileSelect) !== JSON.stringify(beforeMobile) && mobileAriaDesc === 'descending',
      `Сортировка: выбор «Стоимость» на ${mobileWidth} px не изменил порядок или aria-sort (${mobileAriaDesc})`,
    )
    await mobileDir.click()
    const afterMobileDir = await sessionOrder(mobilePage)
    const mobileAriaAsc = await mobilePage.evaluate(() => {
      const th = Array.from(document.querySelectorAll('.dxp-sessions-table th')).find((el) =>
        el.textContent.includes('Стоимость'),
      )
      return th ? th.getAttribute('aria-sort') : null
    })
    check(
      JSON.stringify(afterMobileDir) !== JSON.stringify(afterMobileSelect) && mobileAriaAsc === 'ascending',
      `Сортировка: переключение направления на ${mobileWidth} px не изменило порядок или aria-sort (${mobileAriaAsc})`,
    )
    await mobilePage.close()
  }

  const largePage = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await largePage.addInitScript(() => {
    let stored
    Object.defineProperty(window, '__MOCK_PAYLOAD__', {
      configurable: true,
      get() {
        return stored
      },
      set(value) {
        if (value && Array.isArray(value.sessions) && value.sessions.length) {
          const template = value.sessions[0]
          const now = Date.now()
          value = {
            ...value,
            skippedUsage: 0,
            sessions: Array.from({ length: 250 }, (_, index) => ({
              ...template,
              id: 'large-' + index,
              title: 'Large session ' + index,
              folder: 'project-' + (index % 10),
              createdAt: now - (index % 60) * 86400000,
              lastActiveAt: now - (index % 45) * 86400000,
            })),
          }
        }
        stored = value
      },
    })
  })
  await largePage.goto(`${origin}/docs/stand/index.html?state=data&theme=light`, { waitUntil: 'load' })
  await largePage.waitForFunction(
    () => document.querySelectorAll('.dxp-sessions-table tbody tr').length === 200,
  )
  const showMore = largePage.locator('.dxp-show-more button')
  check(await showMore.isVisible(), 'Большой список: должна быть кнопка «Показать ещё»')
  check(
    (await largePage.locator('.dxp-sessions-table tbody tr').count()) === 200,
    'Большой список: первая порция должна содержать 200 строк',
  )
  await showMore.click()
  await largePage.waitForFunction(
    () => document.querySelectorAll('.dxp-sessions-table tbody tr').length === 250,
  )
  check(
    (await largePage.locator('.dxp-show-more').count()) === 0,
    'Большой список: после показа всех строк кнопка должна исчезнуть',
  )
  const exportLabel = await largePage.locator('.dxp-toolbar .dxp-btn', { hasText: 'Скачать CSV' }).textContent()
  check(
    /250/.test(exportLabel || ''),
    'Большой список: CSV должен экспортировать все 250 строк, а не только видимую порцию',
  )
  await largePage.locator('.dxp-sort-btn', { hasText: 'Стоимость' }).first().click()
  check(
    (await largePage.locator('.dxp-sessions-table tbody tr').count()) === 250,
    'Большой список: сортировка не должна сбрасывать уже показанные строки',
  )
  await largePage.close()

  const clockPage = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await clockPage.clock.install({ time: new Date(Date.UTC(2026, 11, 23, 23, 59, 30)) })
  await clockPage.goto(`${origin}/docs/stand/index.html?state=data&theme=light`, { waitUntil: 'load' })
  await clockPage.waitForSelector('.dxp-table:not(.dxp-model-table) tbody tr')
  await clockPage.locator('.dxp-period select').selectOption('today')
  const todayBefore = await clockPage.locator('.dxp-table:not(.dxp-model-table) tbody tr').count()
  check(todayBefore > 0, 'Фильтр «Сегодня»: до полуночи должны быть строки за сегодня')
  await clockPage.clock.fastForward(2 * 60 * 1000)
  await clockPage.waitForFunction(
    () => !document.querySelector('.dxp-table:not(.dxp-model-table) tbody tr'),
    null,
    { timeout: 3000 },
  )
  const todayAfter = await clockPage.locator('.dxp-table:not(.dxp-model-table) tbody tr').count()
  check(todayAfter === 0, 'Фильтр «Сегодня»: после полуночи фильтр должен пересчитаться без generatedAt')
  await clockPage.close()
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
