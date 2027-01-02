/**
 * Браузерная часть панели «Расходы».
 *
 * Регистрирует две точки:
 *   - `sidebar.panellist` — иконку раздела в левой панели;
 *   - `main` (ключ `expenses-panel`) — страницу, которую она открывает.
 *
 * Серверная часть отдаёт сессии, разбитые по моделям и периодам (пик / непик),
 * а также тарифы DeepSeek и курс ЦБ. Интерфейс пересчитывает примерную
 * стоимость в рублях и показывает, из каких тарифов она получена.
 */
window.__ModuleLoader__.load({
  id: '@local/expenses-panel',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NAMESPACE = 'expenses-panel'
    const PANEL_KEY = 'expenses-panel'
    const DATA_URL = '/expenses-panel/data'
    const NUMBER_LOCALE = 'ru-RU'
    /** Должна совпадать с version в package.json — это проверяется тестом. */
    const PLUGIN_VERSION = '1.1.13'
    const STATS_DEADLINE_RETRY_MS = 3000
    const STATS_DEADLINE_MAX_RETRIES = 3

    /**
     * Интерфейс панели всегда русский: один и тот же словарь регистрируется
     * для всех локалей, а числа и даты везде форматируются по ru-RU.
     */
    const TEXT = {
      nav: 'Расходы',
      title: 'Расходы',
      subtitle: 'Токены, запросы к модели и вызовы инструментов по всем сессиям',
      refresh: 'Обновить',
      refreshRates: 'Запросить курс и цены',
      ratesButtonTitle: 'Заново получить тарифы DeepSeek и курс доллара ЦБ РФ',
      ratesHint: 'Данные обновляются автоматически; кнопки перечитывают журналы или заново запрашивают тарифы и курс.',
      loading: 'Считаем сессии…',
      refreshing: 'Обновляем…',
      throttledNotice: 'Данные обновлены недавно, повторное обновление возможно через {seconds} с.',
      loadError: 'Не удалось загрузить отчёт по расходам.',
      networkError: 'Не удалось связаться с сервером.',
      badPayload: 'Сервер вернул неожиданный ответ.',
      httpError: 'Ошибка сервера (HTTP {status}).',
      retry: 'Повторить',
      today: 'Сегодня',
      allTime: 'За всё время',
      metricInput: 'Входные токены',
      metricOutput: 'Выходные токены',
      metricRequests: 'Запросы к модели',
      metricTools: 'Вызовы инструментов',
      metricCost: 'Примерная стоимость',
      colSession: 'Сессия',
      colDate: 'Дата',
      colInput: 'Вход',
      colOutput: 'Выход',
      colRequests: 'Запросы',
      colTools: 'Инструменты',
      colCost: 'Стоимость',
      empty: 'Сессий пока нет.',
      emptyFiltered: 'Нет сессий по заданным условиям.',
      searchPlaceholder: 'Поиск по сессии, папке или модели',
      periodLabel: 'Период',
      sortLabel: 'Сортировка',
      sortAscending: 'По возрастанию',
      sortDescending: 'По убыванию',
      showMore: 'Показать ещё ({count})',
      periodToday: 'Сегодня',
      period7: '7 дней',
      period30: '30 дней',
      exportCsv: 'Скачать CSV',
      exportCsvCount: 'Скачать CSV ({count} строк)',
      modelsTitle: 'Расходы по моделям',
      periodSummaryAll: 'за всё время',
      periodSummaryToday: 'сессии с активностью сегодня',
      periodSummary7: 'сессии с активностью за 7 дней',
      periodSummary30: 'сессии с активностью за 30 дней',
      unreadable: 'лог не читается',
      subagent: 'подагент',
      unknownModel: 'модель неизвестна',
      legacyTariffGroup: 'до введения пик/непик',
      historicalTariffLabel: '{model} (тариф с {date})',
      generated: 'Обновлено',
      createdLabel: 'Создана:',
      panelError: 'Не удалось отобразить панель расходов.',
      partialError: 'Часть журналов не прочитана — итоги могут быть неполными.',
      deadlineNotice: 'Собраны не все сессии, дочитываем…',
      deadlineStaleNotice: 'Часть данных из прошлого чтения, обновляем…',
      deadlineExhaustedNotice: 'Собраны не все сессии. Нажмите «Обновить», чтобы дочитать',
      skippedUsageNotice: 'Некоторые значения usage некорректны и пропущены ({count}) — стоимость может быть неполной.',
      missingPrices: 'Стоимость неполная: для моделей {models} нет применимого тарифа DeepSeek (отмечено *).',
      missingRate: 'Стоимость неполная: нет курса ЦБ (отмечено *).',
      pricingFallbackLastKnown: 'Тарифы {model} не разобраны, использованы последние полученные',
      pricingFallbackBaseline: 'Тарифы {model} не разобраны, использованы встроенные',
      unreadableHint: 'Журнал сессии не удалось прочитать. Подробности — в логе Harness.',
      timezoneNote: 'Даты и время в панели — по часовому поясу сервера.',
      inputBreakdown: 'Без кэша: {miss}; из кэша: {hit}; запись в кэш: {write}',
      colInputTitle: 'Входные токены: без кэша, из кэша и запись в кэш',
      costNote: 'Оценка: токены × тариф DeepSeek × курс ЦБ; вход с кэшем и без кэша считается по разным ценам.',
      methodTitle: 'Как считается',
      scheduleFallbackNotice: 'Расписание пиковых часов не распознано или распознано не полностью — используются встроенные значения для нераспознанных частей.',
      holidaysFallbackNotice: 'Правило праздничных дней не распознано на странице цен — применяется встроенный календарь КНР.',
      holidaysExpireSoonNote: 'Список праздников КНР заканчивается — обновите его для следующих лет.',
      rateLine: 'Курс ЦБ: {rate} ₽/$',
      rateLineDated: 'Курс ЦБ: {rate} ₽/$ на {date}',
      rateUnavailable: 'Курс ЦБ: нет данных',
      baseline: 'резервный, с cbr.ru не получен',
      pricesLineUpdated: 'Тарифы DeepSeek: обновлены {when}',
      pricesLineBuiltin: 'Тарифы DeepSeek: встроенные',
      pricesLineStale: 'Тарифы DeepSeek: последние полученные ({when})',
      ratesFailed: 'Не удалось обновить {what} — используются последние данные.',
      ratesBuiltinFallback: 'Не удалось получить {what} — используются встроенные значения.',
      pricingWord: 'тарифы DeepSeek',
      rateWord: 'курс ЦБ',
      tariffs: 'Тарифы DeepSeek (за 1 млн токенов, $)',
      assumption: 'допущение',
      assumptionHint: 'Исторические тарифы 16.08–10.09.2026 — допущение: официальный архив страницы недоступен (HTTP 429).',
      colModel: 'Модель',
      colCacheHit: 'Вход (кэш)',
      colCacheMiss: 'Вход (без кэша)',
      colOutputPrice: 'Выход',
      peak: 'пик',
      offPeak: 'непик',
      peakRub: 'Пик, ₽',
      offPeakRub: 'Непик, ₽',
      peakRule: 'Пик: {windows} UTC ({local} сегодня по времени сервера) {days}; в остальное время — непик. Праздники КНР не учитываются.',
      peakRuleWithHolidays: 'Пик: {windows} UTC ({local} сегодня по времени сервера) {days}; в остальное время — непик. Праздники КНР (по пекинской дате) — непик.',
      weekdays: 'по будням',
      selectedDays: 'в указанные дни',
      daily: 'ежедневно',
    }

    /** Последний успешный ответ сервера: переживает переключение разделов. */
    let lastPayload = null
    /** Функция перевода из сервиса локалей; при отсутствии берётся TEXT. */
    let boundTranslate = null

    function text(key, params) {
      let value = null
      if (boundTranslate) {
        try {
          const translated = params === undefined ? boundTranslate(key) : boundTranslate(key, params)
          if (typeof translated === 'string' && translated && translated !== key) value = translated
        } catch (error) {
          /* при ошибке сервиса остаёмся на встроенном словаре */
        }
      }
      if (value == null) {
        const fallback = TEXT[key]
        value = fallback != null ? fallback : key
      }
      if (params && typeof value === 'string') {
        for (const name of Object.keys(params)) {
          value = value.split('{' + name + '}').join(String(params[name]))
        }
      }
      return value
    }

    function count(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : 0
    }

    function pad(value) {
      return value < 10 ? '0' + String(value) : String(value)
    }

    // Форматтеры Intl создаются один раз на вкладку: они дорогие при создании.
    let countFormatter = null
    let usdFormatter = null
    let rateFormatter = null
    const rubFormatters = {}
    const dayFormatters = new Map()
    const clockFormatters = new Map()
    const dayKeyFormatters = new Map()

    function formatTokens(value) {
      const number = count(value)
      if (countFormatter === null) {
        try {
          countFormatter = new Intl.NumberFormat(NUMBER_LOCALE)
        } catch (error) {
          countFormatter = false
        }
      }
      return countFormatter ? countFormatter.format(number) : String(number)
    }

    function formatRub(value) {
      if (value == null || typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (value === 0) return '0 ₽'
      const absolute = Math.abs(value)
      if (absolute < 0.0001) return '<0,0001 ₽'
      const digits = absolute < 0.01 ? 4 : absolute < 1 ? 3 : absolute < 1000 ? 2 : 0
      try {
        let formatter = rubFormatters[digits]
        if (!formatter) {
          formatter = new Intl.NumberFormat(NUMBER_LOCALE, {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
          })
          rubFormatters[digits] = formatter
        }
        return formatter.format(value) + ' ₽'
      } catch (error) {
        return value.toFixed(digits).replace('.', ',') + ' ₽'
      }
    }

    function formatUsdRate(value) {
      const number = count(value)
      try {
        if (usdFormatter === null) {
          usdFormatter = new Intl.NumberFormat(NUMBER_LOCALE, { maximumFractionDigits: 4 })
        }
        return '$' + usdFormatter.format(number)
      } catch (error) {
        return '$' + String(number)
      }
    }

    function formatCbrRate(value) {
      const number = count(value)
      try {
        if (rateFormatter === null) {
          rateFormatter = new Intl.NumberFormat(NUMBER_LOCALE, {
            minimumFractionDigits: 4,
            maximumFractionDigits: 4,
          })
        }
        return rateFormatter.format(number)
      } catch (error) {
        return number.toFixed(4).replace('.', ',')
      }
    }

    function createDayFormatter(timeZone) {
      const options = { day: 'numeric', month: 'short', year: 'numeric' }
      if (timeZone) {
        try {
          return new Intl.DateTimeFormat(NUMBER_LOCALE, Object.assign({}, options, { timeZone }))
        } catch (error) {
          /* неизвестный часовой пояс — используем локальный */
        }
      }
      try {
        return new Intl.DateTimeFormat(NUMBER_LOCALE, options)
      } catch (error) {
        return false
      }
    }

    function dayFormatterFor(timeZone) {
      const key = timeZone || ''
      let formatter = dayFormatters.get(key)
      if (formatter === undefined) {
        formatter = createDayFormatter(timeZone)
        dayFormatters.set(key, formatter)
      }
      return formatter
    }

    function formatDay(time, timeZone) {
      const value = count(time)
      if (!(value > 0)) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      try {
        const formatter = dayFormatterFor(timeZone)
        return formatter ? formatter.format(date) : date.toISOString().slice(0, 10)
      } catch (error) {
        return date.toISOString().slice(0, 10)
      }
    }

    function createClockFormatter(timeZone) {
      const options = { hour: '2-digit', minute: '2-digit' }
      if (timeZone) {
        try {
          return new Intl.DateTimeFormat(NUMBER_LOCALE, Object.assign({}, options, { timeZone }))
        } catch (error) {
          /* неизвестный часовой пояс — используем локальный */
        }
      }
      try {
        return new Intl.DateTimeFormat(NUMBER_LOCALE, options)
      } catch (error) {
        return false
      }
    }

    function clockFormatterFor(timeZone) {
      const key = timeZone || ''
      let formatter = clockFormatters.get(key)
      if (formatter === undefined) {
        formatter = createClockFormatter(timeZone)
        clockFormatters.set(key, formatter)
      }
      return formatter
    }

    function formatClock(time, timeZone) {
      const value = count(time)
      if (!(value > 0)) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      try {
        const formatter = clockFormatterFor(timeZone)
        return formatter ? formatter.format(date) : ''
      } catch (error) {
        return ''
      }
    }

    function formatCsvDateTime(time, timeZone) {
      const value = count(time)
      if (!(value > 0)) return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      const day = dayKeyInZone(timeZone, value)
      const clock = formatClock(value, timeZone)
      if (!day || !clock) return ''
      const parts = day.split('-')
      if (parts.length !== 3) return ''
      return parts[2] + '.' + parts[1] + '.' + parts[0] + ' ' + clock
    }

    function dayKeyInZone(timeZone, time) {
      const now = time === undefined ? new Date() : new Date(time)
      const key = timeZone || ''
      let formatter = dayKeyFormatters.get(key)
      if (formatter === undefined) {
        try {
          formatter = new Intl.DateTimeFormat(NUMBER_LOCALE, {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            ...(timeZone ? { timeZone } : {}),
          })
        } catch (error) {
          formatter = false
        }
        dayKeyFormatters.set(key, formatter)
      }
      if (formatter) {
        try {
          const parts = formatter.formatToParts(now)
          const values = {}
          for (const part of parts) {
            if (part.type === 'year' || part.type === 'month' || part.type === 'day') values[part.type] = part.value
          }
          if (values.year && values.month && values.day) {
            return values.year + '-' + values.month + '-' + values.day
          }
        } catch (error) {
          /* переходим к локальной дате */
        }
      }
      return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
    }

    function baseName(path) {
      if (typeof path !== 'string' || !path) return ''
      const parts = path.split(/[\\/]+/).filter(Boolean)
      return parts.length ? parts[parts.length - 1] : path
    }

    function titleWithVersion(value) {
      return value + ' (' + PLUGIN_VERSION + ')'
    }

    function sessionTitle(row) {
      if (row && typeof row.title === 'string' && row.title.trim()) return row.title.trim()
      if (row && typeof row.id === 'string' && row.id) {
        const id = row.id.startsWith('session-') ? row.id.slice(8) : row.id
        return id.slice(0, 8) || '—'
      }
      return '—'
    }

    function sessionMeta(row) {
      const parts = []
      const folder = row && row.folder ? row.folder : baseName(row && row.cwd)
      if (folder) parts.push(folder)
      const names = row && Array.isArray(row.modelNames) ? row.modelNames : []
      if (names.length) {
        parts.push(
          names
            .map((name) => (name === 'unknown' ? text('unknownModel') : name))
            .join(', '),
        )
      }
      if (row && row.origin === 'subagent') parts.push(text('subagent'))
      if (row && row.error) parts.push(text('unreadable'))
      return parts.join(' · ')
    }

    function emptyTokens() {
      return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    }

    function emptyTotals() {
      return {
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
        toolCalls: 0,
        models: Object.create(null),
      }
    }

    function hasTokens(tokens) {
      return !!(tokens && (tokens.input || tokens.cacheRead || tokens.cacheWrite || tokens.output))
    }

    function totalInputTokens(totals) {
      return count(totals.input) + count(totals.cacheRead) + count(totals.cacheWrite)
    }

    function mergeModelUsage(target, source) {
      if (!source) return
      for (const model of Object.keys(source)) {
        const groups = source[model]
        if (!groups) continue
        let entry = target[model]
        if (!entry) entry = target[model] = { peak: emptyTokens(), offPeak: emptyTokens() }
        for (const rateKey of ['peak', 'offPeak']) {
          const tokens = groups[rateKey]
          if (!tokens) continue
          const slot = entry[rateKey]
          slot.input += count(tokens.input)
          slot.cacheRead += count(tokens.cacheRead)
          slot.cacheWrite += count(tokens.cacheWrite)
          slot.output += count(tokens.output)
        }
      }
    }

    function aggregateRows(rows, pick) {
      const total = emptyTotals()
      for (let index = 0; index < rows.length; index += 1) {
        const source = pick(rows[index])
        if (!source) continue
        total.input += count(source.input)
        total.cacheRead += count(source.cacheRead)
        total.cacheWrite += count(source.cacheWrite)
        total.output += count(source.output)
        total.requests += count(source.requests)
        total.toolCalls += count(source.toolCalls)
        mergeModelUsage(total.models, source.models)
      }
      return total
    }

    /**
     * Синхронно с modelFamily в session-utils.js; общая таблица
     * test/model-match-cases.json. Нечёткое семейство — только deepseek…,
     * flash/pro — отдельный сегмент имени.
     */
    function modelFamily(value) {
      const name = String(value || '').trim().toLowerCase()
      if (!name.startsWith('deepseek')) return null
      if (/(^|[-_.])flash($|[-_.0-9])/.test(name)) return 'flash'
      if (/(^|[-_.])pro($|[-_.0-9])/.test(name)) return 'pro'
      return null
    }

    function findModelPricing(modelName, models) {
      if (!models) return null
      const raw = String(modelName || '').trim().toLowerCase()
      if (!raw) return null
      const hasOwn = (key) => Object.prototype.hasOwnProperty.call(models, key)
      if (raw.indexOf('@') >= 0) return hasOwn(raw) ? models[raw] : null
      // Провайдеры, не являющиеся прямыми DeepSeek, получают ключ с разделителем
      // `::`; их модели официальными тарифами не оцениваются.
      if (raw.indexOf('::') >= 0) return null
      if (hasOwn(raw)) return models[raw]
      const short = raw.indexOf('/') >= 0 ? raw.slice(raw.lastIndexOf('/') + 1) : raw
      if (hasOwn(short)) return models[short]
      const keys = Object.keys(models).filter((item) => item.indexOf('@') < 0)
      const family = modelFamily(short)
      if (family) {
        const key = keys.find((item) => modelFamily(item) === family)
        if (key && hasOwn(key)) return models[key]
      }
      return null
    }

    function modelLabel(key) {
      const value = String(key || '')
      if (value === 'before-peak-pricing') return text('legacyTariffGroup')
      const at = value.indexOf('@')
      if (at > 0) {
        const parts = value.slice(at + 1).split('-')
        const date = parts.length === 3 ? parts[2] + '.' + parts[1] + '.' + parts[0] : value.slice(at + 1)
        return text('historicalTariffLabel', { model: value.slice(0, at), date })
      }
      const index = value.indexOf('::')
      if (index < 0) return value
      return value.slice(0, index) + '/' + value.slice(index + 2)
    }

    function costOfUsage(groups, pricing, usdRub) {
      const result = { rub: 0, missing: [], rateMissing: false }
      if (!groups) return result
      const priceModels = pricing && pricing.models ? pricing.models : {}
      const rate = count(usdRub)
      let hasUsage = false
      for (const model of Object.keys(groups)) {
        const byRate = groups[model]
        if (!byRate) continue
        if (!hasTokens(byRate.peak) && !hasTokens(byRate.offPeak)) continue
        hasUsage = true
        const price = findModelPricing(model, priceModels)
        if (!price) {
          result.missing.push(modelLabel(model))
          continue
        }
        let usd = 0
        for (const rateKey of ['peak', 'offPeak']) {
          const tokens = byRate[rateKey]
          if (!tokens) continue
          usd += (count(tokens.input) * count(price.cacheMiss && price.cacheMiss[rateKey])) / 1000000
          usd += (count(tokens.cacheRead) * count(price.cacheHit && price.cacheHit[rateKey])) / 1000000
          usd += (count(tokens.cacheWrite) * count(price.cacheMiss && price.cacheMiss[rateKey])) / 1000000
          usd += (count(tokens.output) * count(price.output && price.output[rateKey])) / 1000000
        }
        result.rub += usd * rate
      }
      if (hasUsage && !(rate > 0)) result.rateMissing = true
      return result
    }

    function collectMissingModels(rows, pricing) {
      const priceModels = pricing && pricing.models ? pricing.models : {}
      const missing = new Set()
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]
        if (!row || row.error) continue
        const groups = row.models || {}
        for (const model of Object.keys(groups)) {
          const byRate = groups[model]
          if (!byRate) continue
          if (!hasTokens(byRate.peak) && !hasTokens(byRate.offPeak)) continue
          if (!findModelPricing(model, priceModels)) missing.add(modelLabel(model))
        }
      }
      return Array.from(missing)
    }

    function filterRows(rows, options) {
      const query = String((options && options.query) || '').trim().toLowerCase()
      const period = (options && options.period) || 'all'
      const now = options && Number.isFinite(options.now) ? options.now : Date.now()
      const timeZone = options && options.timeZone
      const dayMs = 24 * 60 * 60 * 1000
      const since =
        period === '7d' ? now - 7 * dayMs : period === '30d' ? now - 30 * dayMs : null
      const today = period === 'today' ? dayKeyInZone(timeZone, now) : null
      return rows.filter((row) => {
        if (!row) return false
        const activeAt = count(row.lastActiveAt) || count(row.createdAt)
        if (today) {
          if (dayKeyInZone(timeZone, activeAt) !== today) return false
        } else if (since != null && activeAt < since) {
          return false
        }
        if (query) {
          let haystack = ''
          const append = (value) => {
            if (!value) return
            haystack += (haystack ? ' ' : '') + value
          }
          append(sessionTitle(row))
          append(row.folder)
          append(row.id)
          if (Array.isArray(row.modelNames)) {
            for (let index = 0; index < row.modelNames.length; index += 1) {
              append(row.modelNames[index])
            }
          }
          haystack = haystack.toLowerCase()
          if (haystack.indexOf(query) < 0) return false
        }
        return true
      })
    }

    function sortRows(rows, key, direction, pricing, usdRub) {
      const dir = direction === 'asc' ? 1 : -1
      const sortKey = key || 'date'
      const length = rows.length
      if (!length) return []
      const decorated = new Array(length)
      if (sortKey === 'session') {
        for (let index = 0; index < length; index += 1) {
          decorated[index] = {
            row: rows[index],
            index,
            value: String(sessionTitle(rows[index])),
          }
        }
        decorated.sort((left, right) => {
          const result = left.value.localeCompare(right.value, 'ru')
          return result !== 0 ? result * dir : left.index - right.index
        })
      } else {
        let read
        if (sortKey === 'cost') {
          read = (row) => costOfUsage(row.models, pricing, usdRub).rub
        } else if (sortKey === 'input') {
          read = (row) => totalInputTokens(row)
        } else if (sortKey === 'output') {
          read = (row) => count(row.output)
        } else if (sortKey === 'requests') {
          read = (row) => count(row.requests)
        } else if (sortKey === 'tools') {
          read = (row) => count(row.toolCalls)
        } else {
          read = (row) => count(row.lastActiveAt) || count(row.createdAt)
        }
        for (let index = 0; index < length; index += 1) {
          decorated[index] = { row: rows[index], index, value: read(rows[index]) }
        }
        decorated.sort((left, right) => {
          if (left.value === right.value) return left.index - right.index
          return (left.value < right.value ? -1 : 1) * dir
        })
      }
      const result = new Array(length)
      for (let index = 0; index < length; index += 1) result[index] = decorated[index].row
      return result
    }

    function modelSummary(rows, pricing, usdRub) {
      const total = aggregateRows(rows, (row) => row)
      const result = []
      for (const key of Object.keys(total.models)) {
        const groups = total.models[key]
        if (!groups) continue
        const cost = costOfUsage({ [key]: groups }, pricing, usdRub)
        const peakCost = costOfUsage(
          { [key]: { peak: groups.peak, offPeak: emptyTokens() } },
          pricing,
          usdRub,
        )
        const offPeakCost = costOfUsage(
          { [key]: { peak: emptyTokens(), offPeak: groups.offPeak } },
          pricing,
          usdRub,
        )
        const peakTokens = groups.peak || emptyTokens()
        const offPeakTokens = groups.offPeak || emptyTokens()
        result.push({
          key,
          label: modelLabel(key),
          input:
            totalInputTokens(peakTokens) + totalInputTokens(offPeakTokens),
          output: count(peakTokens.output) + count(offPeakTokens.output),
          peakCost: peakCost.rub,
          offPeakCost: offPeakCost.rub,
          peakMissing: peakCost.missing,
          offPeakMissing: offPeakCost.missing,
          cost: cost.rub,
          missing: cost.missing,
          rateMissing: cost.rateMissing === true,
          peakRateMissing: peakCost.rateMissing === true,
          offPeakRateMissing: offPeakCost.rateMissing === true,
        })
      }
      result.sort((a, b) => b.cost - a.cost || b.input - a.input)
      return result
    }

    function modelSummaryForPeriod(rows, options, pricing, usdRub) {
      return modelSummary(filterRows(rows, options), pricing, usdRub)
    }

    function periodSummaryLabel(period) {
      if (period === 'today') return text('periodSummaryToday')
      if (period === '7d') return text('periodSummary7')
      if (period === '30d') return text('periodSummary30')
      return text('periodSummaryAll')
    }

    function collectHistoricalKeys(rows) {
      const keys = new Set()
      for (const row of rows || []) {
        const groups = row && row.models
        if (!groups) continue
        for (const key of Object.keys(groups)) {
          if (key.indexOf('@') > 0) keys.add(key)
        }
      }
      return keys
    }

    function rowHasHistorical(row) {
      return collectHistoricalKeys([row]).size > 0
    }

    function rowHasAssumption(row, pricing) {
      if (!row) return false
      if (rowHasHistorical(row)) return true
      const groups = row.models
      const priceModels = pricing && pricing.models
      if (!groups || !priceModels) return false
      for (const key of Object.keys(groups)) {
        const price = priceModels[key]
        if (price && price.assumption === true) return true
      }
      return false
    }

    function csvCell(value) {
      const valueString = value === undefined || value === null ? '' : String(value)
      const unsafePrefix =
        /^[=+\-@\t\r\n]/.test(valueString) ||
        /^[\s\u0000-\u001f]+[=+\-@]/.test(valueString)
      const safe = unsafePrefix ? "'" + valueString : valueString
      if (/[;"\r\n]/.test(safe)) {
        return '"' + safe.replace(/"/g, '""') + '"'
      }
      return safe
    }

    function buildCsv(rows, pricing, usdRub, timeZone) {
      const headers = [
        'Сессия',
        'Модель',
        'Папка',
        'Создана',
        'Последняя активность',
        'Вход без кэша',
        'Вход из кэша',
        'Запись в кэш',
        'Выход',
        'Запросы',
        'Инструменты',
        'Стоимость (₽, оценка)',
        'Статус',
        'Неполная стоимость',
        'Пропущено usage',
        'Допущение',
      ]
      const lines = [headers.map(csvCell).join(';')]
      for (const row of rows) {
        const time = (value) => {
          return formatCsvDateTime(value, timeZone)
        }
        const failed = Boolean(row && row.error)
        const cost = row && !failed ? costOfUsage(row.models, pricing, usdRub) : null
        const costIncomplete = Boolean(
          cost && ((cost.missing && cost.missing.length) || cost.rateMissing === true),
        )
        const failedValue = failed ? '—' : null
        const skipped = !failed && row && count(row.skippedUsage) > 0 ? count(row.skippedUsage) : 0
        const values = [
          row ? sessionTitle(row) : '',
          row && Array.isArray(row.modelNames) ? row.modelNames.join('; ') : '',
          row && row.folder ? row.folder : '',
          row ? time(row.createdAt) : '',
          row ? time(count(row.lastActiveAt) || count(row.createdAt)) : '',
          failedValue !== null ? failedValue : row ? count(row.input) : 0,
          failedValue !== null ? failedValue : row ? count(row.cacheRead) : 0,
          failedValue !== null ? failedValue : row ? count(row.cacheWrite) : 0,
          failedValue !== null ? failedValue : row ? count(row.output) : 0,
          failedValue !== null ? failedValue : row ? count(row.requests) : 0,
          failedValue !== null ? failedValue : row ? count(row.toolCalls) : 0,
          formatCsvCost(cost),
          failed ? 'ошибка' : skipped > 0 ? 'частично' : 'ok',
          failed ? '—' : costIncomplete || skipped > 0 ? 'да' : 'нет',
          failed ? '—' : skipped,
          failed ? '—' : rowHasAssumption(row, pricing) ? 'да' : 'нет',
        ]
        lines.push(values.map(csvCell).join(';'))
      }
      return '\uFEFF' + lines.join('\r\n') + '\r\n'
    }

    function buildVisibleCsv(rows, options, pricing, usdRub) {
      const filtered = filterRows(rows, options)
      const sorted = sortRows(filtered, options.sortKey, options.sortDir, pricing, usdRub)
      return buildCsv(sorted, pricing, usdRub, options.timeZone)
    }

    function formatEstimate(cost) {
      if (!cost) return '—'
      if ((cost.missing && cost.missing.length) || cost.rateMissing === true) {
        if (!(cost.rub > 0)) return '—*'
        return formatRub(cost.rub) + '*'
      }
      return formatRub(cost.rub)
    }

    function formatCsvCost(cost) {
      if (!cost || !Number.isFinite(cost.rub) || !(cost.rub >= 0)) return ''
      if (((cost.missing && cost.missing.length) || cost.rateMissing === true) && !(cost.rub > 0)) return ''
      return cost.rub.toFixed(4).replace('.', ',')
    }

    function costWarning(cost) {
      const models = cost && Array.isArray(cost.missing) ? cost.missing : []
      const rateMissing = Boolean(cost && cost.rateMissing === true)
      if (!models.length && !rateMissing) return undefined
      const parts = []
      if (models.length) parts.push(text('missingPrices', { models: models.join(', ') }))
      if (rateMissing) parts.push(text('missingRate'))
      return parts.join(' ')
    }

    function fetchErrorMessage(error) {
      const message = error && typeof error.message === 'string' ? error.message : ''
      if (message.indexOf('HTTP ') === 0) {
        return text('httpError', { status: message.slice(5) })
      }
      if (message === 'bad-payload') return text('badPayload')
      return text('networkError')
    }

    function useStats() {
      const [request, setRequest] = React.useState({ id: 0, logs: false, rates: false })
      const [state, setState] = React.useState(() =>
        lastPayload
          ? { status: 'ready', data: lastPayload, error: null }
          : { status: 'loading', data: null, error: null },
      )
      const deadlineRetries = React.useRef(0)
      const deadlineExhausted = React.useRef(false)

      React.useEffect(() => {
        let alive = true
        let controller = null
        let followUpTimer = null
        if (typeof AbortController === 'function') controller = new AbortController()

        setState((previous) => ({
          status: previous.data ? 'refreshing' : 'loading',
          data: previous.data,
          error: null,
        }))

        const params = []
        if (request.logs) params.push('refresh=1')
        if (request.rates) params.push('rates=1')
        const url = DATA_URL + (params.length ? '?' + params.join('&') : '')
        fetch(url, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller ? controller.signal : undefined,
        })
          .then((response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return response.json()
          })
          .then((data) => {
            if (!alive) return
            if (!data || typeof data !== 'object' || Array.isArray(data.sessions) === false) {
              throw new Error('bad-payload')
            }
            const deadlineExceeded = data.deadlineExceeded === true
            if (!deadlineExceeded) {
              deadlineRetries.current = 0
              deadlineExhausted.current = false
            }
            let scheduleDeadlineRetry = false
            if (deadlineExceeded && data.ratesRefreshing !== true) {
              if (deadlineRetries.current < STATS_DEADLINE_MAX_RETRIES) {
                deadlineRetries.current += 1
                deadlineExhausted.current = false
                scheduleDeadlineRetry = true
              } else {
                deadlineExhausted.current = true
              }
            }
            lastPayload = data
            setState({ status: 'ready', data, error: null })
            if (data.ratesRefreshing === true) {
              followUpTimer = setTimeout(() => {
                if (!alive) return
                setRequest((previous) => ({ id: previous.id + 1, logs: false, rates: false }))
              }, 1500)
            } else if (scheduleDeadlineRetry) {
              followUpTimer = setTimeout(() => {
                if (!alive) return
                setRequest((previous) => ({ id: previous.id + 1, logs: false, rates: false }))
              }, STATS_DEADLINE_RETRY_MS)
            }
          })
          .catch((error) => {
            if (!alive) return
            if (error && error.name === 'AbortError') return
            setState((previous) => ({
              status: 'error',
              data: previous.data,
              error: fetchErrorMessage(error),
            }))
          })

        return () => {
          alive = false
          if (controller) controller.abort()
          if (followUpTimer !== null) clearTimeout(followUpTimer)
        }
      }, [request.id])

      const refreshLogs = React.useCallback(() => {
        deadlineRetries.current = 0
        deadlineExhausted.current = false
        setRequest((previous) => ({ id: previous.id + 1, logs: true, rates: false }))
      }, [])

      const refreshData = React.useCallback(() => {
        deadlineRetries.current = 0
        deadlineExhausted.current = false
        setRequest((previous) => ({ id: previous.id + 1, logs: false, rates: false }))
      }, [])

      const refreshRates = React.useCallback(() => {
        deadlineRetries.current = 0
        deadlineExhausted.current = false
        setRequest((previous) => ({ id: previous.id + 1, logs: false, rates: true }))
      }, [])

      return {
        state,
        refreshLogs,
        refreshData,
        refreshRates,
        deadlineExhausted: deadlineExhausted.current,
      }
    }

    function Metric(props) {
      return h('div', { className: 'dxp-metric' + (props.className ? ' ' + props.className : '') },
        h('span', { className: 'dxp-metric-label', title: props.label }, props.label),
        h('span', { className: 'dxp-metric-value', title: props.valueTitle }, props.value),
      )
    }

    function SummaryCard(props) {
      const totals = props.totals
      const cost = costOfUsage(totals.models, props.pricing, props.usdRub)
      return h('section', { className: 'dxp-card' },
        h('h2', { className: 'dxp-card-title' }, props.title),
        h('div', { className: 'dxp-metrics' },
          h(Metric, {
            className: 'dxp-metric-cost',
            label: text('metricCost'),
            value: formatEstimate(cost),
            valueTitle: costWarning(cost),
          }),
          h(Metric, {
            label: text('metricInput'),
            value: formatTokens(totalInputTokens(totals)),
            valueTitle: text('inputBreakdown', {
              miss: formatTokens(totals.input),
              hit: formatTokens(totals.cacheRead),
              write: formatTokens(totals.cacheWrite),
            }),
          }),
          h(Metric, { label: text('metricOutput'), value: formatTokens(totals.output) }),
          h(Metric, { label: text('metricRequests'), value: formatTokens(totals.requests) }),
          h(Metric, { label: text('metricTools'), value: formatTokens(totals.toolCalls) }),
        ),
      )
    }

    function rateSummary(rate) {
      const usdRub = count(rate.usdRub)
      if (!(usdRub > 0)) return text('rateUnavailable')
      let rateText = formatCbrRate(usdRub)
      rateText = rate.date
        ? text('rateLineDated', { rate: rateText, date: rate.date })
        : text('rateLine', { rate: rateText })
      if (!rate.live) rateText += ' (' + text('baseline') + ')'
      return rateText
    }

    function sourceFailureText(pricing, rate) {
      const messages = []
      if (pricing && pricing.error) {
        messages.push(
          text(pricing.fetchedAt ? 'ratesFailed' : 'ratesBuiltinFallback', {
            what: text('pricingWord'),
          }),
        )
      }
      if (rate && rate.error) {
        messages.push(
          text(rate.fetchedAt ? 'ratesFailed' : 'ratesBuiltinFallback', {
            what: text('rateWord'),
          }),
        )
      }
      return messages.join(' ')
    }

    function scheduleFallbackText(pricing) {
      if (!pricing) return ''
      const parts = []
      if (pricing.peakWindowsConfirmed === false || pricing.peakWeekdaysConfirmed === false) {
        parts.push(text('scheduleFallbackNotice'))
      }
      if (pricing.peakHolidaysConfirmed === false) parts.push(text('holidaysFallbackNotice'))
      return parts.join(' ')
    }

    function pricingFallbackText(pricing) {
      if (!pricing || pricing.partial !== true || !Array.isArray(pricing.skippedModels)) return ''
      const sources = pricing.priceSources && typeof pricing.priceSources === 'object'
        ? pricing.priceSources
        : {}
      const models = pricing.models && typeof pricing.models === 'object' ? pricing.models : {}
      const parts = []
      for (const rawName of pricing.skippedModels) {
        const name = String(rawName || '')
        if (!name) continue
        const source = sources[name] || (models[name] && models[name].priceSource)
        if (source === 'lastKnown') {
          parts.push(text('pricingFallbackLastKnown', { model: modelLabel(name) }))
        } else if (source === 'baseline') {
          parts.push(text('pricingFallbackBaseline', { model: modelLabel(name) }))
        }
      }
      return parts.join('; ')
    }

    function deadlineNoticeText(data, rows, exhausted) {
      if (!data || data.deadlineExceeded !== true) return ''
      if (exhausted === true) return text('deadlineExhaustedNotice')
      const hasStale = Array.isArray(rows) && rows.some((row) => row && row.stale === true)
      return text(hasStale ? 'deadlineStaleNotice' : 'deadlineNotice')
    }

    function SourceInfo(props) {
      const pricing = props.pricing || {}
      const rate = props.rate || {}
      const rateText = rateSummary(rate)

      let pricesText
      if (pricing.fetchedAt) {
        const when =
          formatDay(pricing.fetchedAt, props.timeZone) + ', ' + formatClock(pricing.fetchedAt, props.timeZone)
        pricesText = text(pricing.live ? 'pricesLineUpdated' : 'pricesLineStale', { when })
      } else {
        pricesText = text('pricesLineBuiltin')
      }

      return h('div', { className: 'dxp-rates' },
        h('div', { className: 'dxp-rates-line', 'aria-live': 'polite' },
          h('span', null, rateText),
          h('span', null, pricesText),
        ),
        h('div', { className: 'dxp-rates-note' }, peakRuleText(pricing, props.timeZone)),
        h('div', { className: 'dxp-rates-note' }, text('costNote')),
        props.holidaysExpireSoon
          ? h('div', { className: 'dxp-rates-note' }, text('holidaysExpireSoonNote'))
          : null,
        props.timeZone
          ? h('div', { className: 'dxp-rates-note' }, text('timezoneNote'))
          : null,
      )
    }

    function formatUtcMinutes(minutes) {
      const total = Math.max(0, Math.round(count(minutes)))
      return pad(Math.floor(total / 60) % 24) + ':' + pad(total % 60)
    }

    function formatLocalMinutes(minutes, timeZone) {
      const now = new Date()
      const date = new Date(
        Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          0,
          Math.round(count(minutes)),
        ),
      )
      return formatClock(date.getTime(), timeZone)
    }

    function peakRuleText(pricing, timeZone) {
      const windows = pricing && Array.isArray(pricing.peakWindowsUtc) ? pricing.peakWindowsUtc : []
      const textWindows = windows
        .map((window) =>
          Array.isArray(window) && window.length >= 2
            ? formatUtcMinutes(window[0]) + '–' + formatUtcMinutes(window[1])
            : '',
        )
        .filter(Boolean)
        .join(' и ')
      const localWindows = windows
        .map((window) =>
          Array.isArray(window) && window.length >= 2
            ? formatLocalMinutes(window[0], timeZone) + '–' + formatLocalMinutes(window[1], timeZone)
            : '',
        )
        .filter(Boolean)
        .join(' и ')
      const days = pricing && Array.isArray(pricing.peakWeekdays) ? pricing.peakWeekdays : []
      let daysLabel = text('selectedDays')
      if (days.length === 7) daysLabel = text('daily')
      else if (days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.indexOf(day) >= 0)) {
        daysLabel = text('weekdays')
      }
      const ruleKey = pricing && pricing.peakHolidaysApplied ? 'peakRuleWithHolidays' : 'peakRule'
      return text(ruleKey, {
        windows: textWindows || '—',
        local: localWindows || '—',
        days: daysLabel,
      })
    }

    function RateCell(props) {
      return h('td', null,
        h('span', { className: 'dxp-tariff-rate' }, text('peak') + ': ' + formatUsdRate(props.rates && props.rates.peak)),
        h('span', { className: 'dxp-tariff-rate' }, text('offPeak') + ': ' + formatUsdRate(props.rates && props.rates.offPeak)),
      )
    }

    function AssumptionBadge() {
      return h('span', {
        className: 'dxp-badge',
        title: text('assumptionHint'),
      }, text('assumption'))
    }

    function isAssumptionPrice(model, price, historicalKeys) {
      return Boolean(price && price.assumption === true) || historicalKeys.has(model)
    }

    function TariffDetails(props) {
      const pricing = props.pricing
      const models = pricing && pricing.models ? Object.keys(pricing.models) : []
      const historicalKeys = props.historicalKeys || new Set()
      if (!models.length) return null
      return h('details', { className: 'dxp-tariffs' },
        h('summary', { className: 'dxp-tariffs-summary' }, text('tariffs')),
        h('div', { className: 'dxp-tariffs-body' },
          h('table', { className: 'dxp-tariff-table' },
            h('thead', null,
              h('tr', null,
                h('th', null, text('colModel')),
                h('th', null, text('colCacheHit')),
                h('th', null, text('colCacheMiss')),
                h('th', null, text('colOutputPrice')),
              ),
            ),
            h('tbody', null, models.map((model) => {
              const price = pricing.models[model]
              return h('tr', { key: model },
                h('td', { className: 'dxp-tariff-model' },
                  modelLabel(model),
                  isAssumptionPrice(model, price, historicalKeys) ? h(AssumptionBadge) : null,
                ),
                h(RateCell, { rates: price.cacheHit }),
                h(RateCell, { rates: price.cacheMiss }),
                h(RateCell, { rates: price.output }),
              )
            })),
          ),
          h('p', { className: 'dxp-tariff-note' }, peakRuleText(pricing, props.timeZone)),
        ),
      )
    }

    function ModelSummary(props) {
      const items = props.items || []
      if (!items.length) return null
      const periodLabel = props.period ? periodSummaryLabel(props.period) : ''
      return h('section', { className: 'dxp-model-section' },
        h('h2', { className: 'dxp-section-title' },
          text('modelsTitle') + (periodLabel ? ' — ' + periodLabel : ''),
        ),
        h('div', { className: 'dxp-table-scroll dxp-model-scroll' },
          h('table', { className: 'dxp-table dxp-model-table' },
            h('thead', null,
              h('tr', null,
                h('th', null, text('colModel')),
                h('th', { className: 'dxp-th-num' }, text('colInput')),
                h('th', { className: 'dxp-th-num' }, text('colOutput')),
                h('th', { className: 'dxp-th-num' }, text('peakRub')),
                h('th', { className: 'dxp-th-num' }, text('offPeakRub')),
                h('th', { className: 'dxp-th-num' }, text('colCost')),
              ),
            ),
            h('tbody', null, items.map((item) => {
              const cost = {
                rub: item.cost,
                missing: item.missing || [],
                rateMissing: item.rateMissing === true,
              }
              const costTitle = costWarning(cost)
              const peakCost = {
                rub: item.peakCost,
                missing: item.peakMissing || [],
                rateMissing: item.peakRateMissing === true,
              }
              const offPeakCost = {
                rub: item.offPeakCost,
                missing: item.offPeakMissing || [],
                rateMissing: item.offPeakRateMissing === true,
              }
              return h('tr', { key: item.key },
                h('td', { className: 'dxp-tariff-model' }, item.label),
                h('td', { className: 'dxp-num' }, formatTokens(item.input)),
                h('td', { className: 'dxp-num' }, formatTokens(item.output)),
                h('td', { className: 'dxp-num' }, formatEstimate(peakCost)),
                h('td', { className: 'dxp-num' }, formatEstimate(offPeakCost)),
                h('td', { className: 'dxp-num dxp-cost', title: costTitle }, formatEstimate(cost)),
              )
            })),
          ),
          h('div', { className: 'dxp-model-cards' }, items.map((item) => {
            const cost = {
              rub: item.cost,
              missing: item.missing || [],
              rateMissing: item.rateMissing === true,
            }
            const costTitle = costWarning(cost)
            return h('article', { key: item.key, className: 'dxp-model-card' },
              h('div', { className: 'dxp-model-card-head' },
                h('h3', { className: 'dxp-model-card-name' }, item.label),
                h('div', { className: 'dxp-model-card-cost-block' },
                  h('span', { className: 'dxp-model-card-cost-label' }, text('colCost')),
                  h('strong', { className: 'dxp-model-card-cost', title: costTitle }, formatEstimate(cost)),
                ),
              ),
              h('div', { className: 'dxp-model-card-facts' },
                h('div', { className: 'dxp-model-card-fact' },
                  h('span', { className: 'dxp-model-card-fact-label' }, text('colInput')),
                  h('span', { className: 'dxp-model-card-fact-value' }, formatTokens(item.input)),
                ),
                h('div', { className: 'dxp-model-card-fact' },
                  h('span', { className: 'dxp-model-card-fact-label' }, text('colOutput')),
                  h('span', { className: 'dxp-model-card-fact-value' }, formatTokens(item.output)),
                ),
                h('div', { className: 'dxp-model-card-fact' },
                  h('span', { className: 'dxp-model-card-fact-label' }, text('peakRub')),
                  h('span', { className: 'dxp-model-card-fact-value' },
                    formatEstimate({
                      rub: item.peakCost,
                      missing: item.peakMissing || [],
                      rateMissing: item.peakRateMissing === true,
                    }),
                  ),
                ),
                h('div', { className: 'dxp-model-card-fact' },
                  h('span', { className: 'dxp-model-card-fact-label' }, text('offPeakRub')),
                  h('span', { className: 'dxp-model-card-fact-value' },
                    formatEstimate({
                      rub: item.offPeakCost,
                      missing: item.offPeakMissing || [],
                      rateMissing: item.offPeakRateMissing === true,
                    }),
                  ),
                ),
              ),
            )
          })),
        ),
      )
    }

    const Row = React.memo(function Row(props) {
      const row = props.row
      const timeZone = props.timeZone
      const failed = Boolean(row.error)
      const activeAt = count(row.lastActiveAt) || count(row.createdAt)
      const cost = costOfUsage(row.models, props.pricing, props.usdRub)
      const meta = sessionMeta(row)
      const historical = rowHasHistorical(row)
      const title = sessionTitle(row)
      const number = (value) => (failed ? '—' : formatTokens(value))
      const costTitle =
        failed ? undefined : costWarning(cost)
      return h('tr', { className: failed ? 'dxp-row-error' : undefined },
        h('td', { className: 'dxp-cell-session' },
          h('span', { className: 'dxp-session-name', title }, title),
          meta
            ? h('span', {
              className: 'dxp-session-meta',
              title: row.error
                ? text('unreadableHint')
                : row.folder || '',
            }, meta, historical ? h(AssumptionBadge) : null)
            : null,
          h('span', { className: 'dxp-mobile-cost' },
            h('span', { className: 'dxp-mobile-cost-label' }, text('colCost')),
            h('span', { className: 'dxp-mobile-cost-value', title: costTitle },
              failed ? '—' : formatEstimate(cost),
            ),
          ),
        ),
        h('td', {
          'data-label': text('colDate'),
          title: count(row.createdAt)
            ? text('createdLabel') + ' ' + formatDay(row.createdAt, timeZone)
            : undefined,
        },
          h('span', { className: 'dxp-date' }, formatDay(activeAt, timeZone)),
          h('span', { className: 'dxp-date-time' }, formatClock(activeAt, timeZone)),
        ),
        h('td', {
          className: 'dxp-num',
          'data-label': text('colInput'),
          title: failed
            ? undefined
            : text('inputBreakdown', {
              miss: formatTokens(row.input),
              hit: formatTokens(row.cacheRead),
              write: formatTokens(row.cacheWrite),
            }),
        }, number(totalInputTokens(row))),
        h('td', { className: 'dxp-num', 'data-label': text('colOutput') }, number(row.output)),
        h('td', { className: 'dxp-num', 'data-label': text('colRequests') }, number(row.requests)),
        h('td', { className: 'dxp-num', 'data-label': text('colTools') }, number(row.toolCalls)),
        h('td', {
          className: 'dxp-num dxp-cost',
          'data-label': text('colCost'),
          title: costTitle,
        }, failed ? '—' : formatEstimate(cost)),
      )
    })

    const EMPTY_ROWS = []
    const ROW_BATCH = 200

    function useNow(intervalMs) {
      const [now, setNow] = React.useState(() => Date.now())
      React.useEffect(() => {
        if (typeof window === 'undefined') return undefined
        const timer = window.setInterval(() => setNow(Date.now()), intervalMs || 60000)
        return () => window.clearInterval(timer)
      }, [intervalMs])
      return now
    }

    function SpendPanel() {
      const stats = useStats()
      const data = stats.state.data
      const rows = data && Array.isArray(data.sessions) ? data.sessions : EMPTY_ROWS
      const pricing = data ? data.pricing : null
      const rate = data ? data.rate : null
      const usdRub = count(rate && rate.usdRub)
      const timeZone = data && typeof data.timezone === 'string' && data.timezone ? data.timezone : undefined
      const generatedAt = data ? count(data.generatedAt) : 0
      const [query, setQuery] = React.useState('')
      const [period, setPeriod] = React.useState('all')
      const [sortKey, setSortKey] = React.useState('date')
      const [sortDir, setSortDir] = React.useState('desc')
      const [visibleState, setVisibleState] = React.useState({ source: null, count: ROW_BATCH })

      const allTotals = React.useMemo(() => aggregateRows(rows, (row) => row), [rows])
      const todayTotals = React.useMemo(() => aggregateRows(rows, (row) => row.today), [rows])
      const unreadable = React.useMemo(
        () => rows.reduce((total, row) => total + (row && row.error ? 1 : 0), 0)
          + (data ? count(data.invalidRecords) : 0),
        [rows, data],
      )
      const missingModels = React.useMemo(() => collectMissingModels(rows, pricing), [rows, pricing])
      const now = useNow(60 * 1000)
      const filteredRows = React.useMemo(
        () => filterRows(rows, { query, period, now, timeZone }),
        [rows, query, period, now, timeZone, generatedAt],
      )
      const visibleScope = React.useMemo(
        () => ({ rows, query, period, timeZone }),
        [rows, query, period, timeZone],
      )
      const sortedRows = React.useMemo(
        () => sortRows(filteredRows, sortKey, sortDir, pricing, usdRub),
        [filteredRows, sortKey, sortDir, pricing, usdRub],
      )
      const historicalKeys = React.useMemo(
        () => collectHistoricalKeys(filteredRows),
        [filteredRows],
      )
      const modelItems = React.useMemo(
        () => modelSummary(filteredRows, pricing, usdRub),
        [filteredRows, pricing, usdRub],
      )
      const visibleCount = visibleState.source === visibleScope ? visibleState.count : ROW_BATCH
      const busy = stats.state.status === 'loading' || stats.state.status === 'refreshing'

      const busyRef = React.useRef(false)
      busyRef.current = busy
      const generatedAtRef = React.useRef(0)
      generatedAtRef.current = generatedAt

      // Автообновление: при возврате фокуса/вкладки и раз в 15 минут, пока
      // панель открыта и видима. Это подхватывает и обновление тарифов/курса.
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
        const maybeRefresh = (minAgeMs) => {
          if (busyRef.current) return
          if (Date.now() - generatedAtRef.current < minAgeMs) return
          stats.refreshData()
        }
        const interval = window.setInterval(() => {
          if (document.visibilityState === 'visible') maybeRefresh(60 * 1000)
        }, 15 * 60 * 1000)
        const onVisibility = () => {
          if (document.visibilityState === 'visible') maybeRefresh(5 * 60 * 1000)
        }
        const onFocus = () => maybeRefresh(5 * 60 * 1000)
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('focus', onFocus)
        return () => {
          window.clearInterval(interval)
          document.removeEventListener('visibilitychange', onVisibility)
          window.removeEventListener('focus', onFocus)
        }
      }, [stats.refreshData])

      // Смена суток по часовому поясу сервера: пересчитываем карточку «Сегодня».
      React.useEffect(() => {
        if (typeof window === 'undefined') return undefined
        let lastDay = dayKeyInZone(timeZone)
        const check = () => {
          const day = dayKeyInZone(timeZone)
          if (day === lastDay) return
          if (busyRef.current) return
          lastDay = day
          stats.refreshData()
        }
        const timer = window.setInterval(check, 60 * 1000)
        return () => window.clearInterval(timer)
      }, [stats.refreshData, timeZone])

      const cards = data
        ? h('div', { className: 'dxp-cards' },
          h(SummaryCard, { key: 'today', title: text('today'), totals: todayTotals, pricing, usdRub }),
          h(SummaryCard, { key: 'all', title: text('allTime'), totals: allTotals, pricing, usdRub }),
        )
        : null

      const banner = stats.state.status === 'error'
        ? h('div', { className: 'dxp-banner', role: 'alert' },
          h('span', null, stats.state.error || text('loadError')),
          h('button', { className: 'dxp-btn', type: 'button', onClick: stats.refreshLogs }, text('retry')),
        )
        : null

      const sourceWarningText = data
        ? [
          sourceFailureText(pricing, rate),
          scheduleFallbackText(pricing),
          pricingFallbackText(pricing),
        ].filter(Boolean).join(' ')
        : ''
      const sourceWarning = sourceWarningText
        ? h('div', { className: 'dxp-notice-inline dxp-source-warning', role: 'status' }, sourceWarningText)
        : null

      const missingNotice = missingModels.length
        ? h('div', { className: 'dxp-notice dxp-notice-inline', role: 'status' },
          text('missingPrices', { models: missingModels.join(', ') }),
        )
        : null

      const partial = unreadable > 0
        ? h('div', { className: 'dxp-notice dxp-notice-inline', role: 'status' }, text('partialError'))
        : null

      const deadlineNoticeContent = deadlineNoticeText(data, rows, stats.deadlineExhausted)
      const deadlineNotice = deadlineNoticeContent
        ? h('div', { className: 'dxp-notice dxp-notice-inline', role: 'status' }, deadlineNoticeContent)
        : null

      const skippedUsage = data ? count(data.skippedUsage) : 0
      const skippedUsageNotice = skippedUsage > 0
        ? h('div', { className: 'dxp-notice dxp-notice-inline', role: 'status' },
          text('skippedUsageNotice', { count: formatTokens(skippedUsage) }),
        )
        : null

      const onSort = (key) => {
        if (sortKey === key) {
          setSortDir((previous) => (previous === 'asc' ? 'desc' : 'asc'))
        } else {
          setSortKey(key)
          setSortDir(key === 'session' ? 'asc' : 'desc')
        }
      }
      const onSortSelect = (key) => {
        if (sortKey === key) return
        setSortKey(key)
        setSortDir(key === 'session' ? 'asc' : 'desc')
      }
      const toggleSortDir = () => {
        setSortDir((previous) => (previous === 'asc' ? 'desc' : 'asc'))
      }
      const sortOptions = [
        ['session', 'colSession'],
        ['date', 'colDate'],
        ['input', 'colInput'],
        ['output', 'colOutput'],
        ['requests', 'colRequests'],
        ['tools', 'colTools'],
        ['cost', 'colCost'],
      ]
      const sortMark = (key) => (sortKey === key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : '')
      const sortHeader = (key, label, numeric, title) =>
        h('th', {
          className: (numeric ? 'dxp-th-num ' : '') + 'dxp-th-sort',
          'aria-sort': sortKey === key ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none',
        }, h('button', {
          className: 'dxp-sort-btn',
          type: 'button',
          title,
          onClick: () => onSort(key),
        }, label, h('span', { className: 'dxp-sort-mark', 'aria-hidden': true }, sortMark(key))))

      const downloadCsv = () => {
        if (
          typeof document === 'undefined' ||
          typeof Blob === 'undefined' ||
          typeof URL === 'undefined' ||
          typeof URL.createObjectURL !== 'function'
        ) {
          return
        }
        const csv = buildVisibleCsv(
          rows,
          { query, period, now, timeZone, sortKey, sortDir },
          pricing,
          usdRub,
        )
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.href = url
        link.download = 'expenses-' + dayKeyInZone(timeZone) + '.csv'
        document.body.appendChild(link)
        link.click()
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url), 0)
      }

      const toolbar = data
        ? h('div', { className: 'dxp-toolbar' },
          h('input', {
            className: 'dxp-input',
            type: 'search',
            placeholder: text('searchPlaceholder'),
            'aria-label': text('searchPlaceholder'),
            value: query,
            onChange: (event) => setQuery(event.target.value),
          }),
          h('label', { className: 'dxp-period' },
            h('span', null, text('periodLabel')),
            h('select', {
              className: 'dxp-select',
              value: period,
              onChange: (event) => setPeriod(event.target.value),
            },
              h('option', { value: 'all' }, text('allTime')),
              h('option', { value: 'today' }, text('periodToday')),
              h('option', { value: '7d' }, text('period7')),
              h('option', { value: '30d' }, text('period30')),
            ),
          ),
          h('button', {
            className: 'dxp-btn',
            type: 'button',
            onClick: downloadCsv,
            disabled: !sortedRows.length,
          }, text('exportCsvCount', { count: sortedRows.length })),
          h('div', { className: 'dxp-mobile-sort' },
            h('span', { 'aria-hidden': true }, text('sortLabel')),
            h('select', {
              className: 'dxp-select',
              value: sortKey,
              'aria-label': text('sortLabel'),
              onChange: (event) => onSortSelect(event.target.value),
            }, sortOptions.map(([key, labelKey]) =>
              h('option', { key, value: key }, text(labelKey)),
            )),
            h('button', {
              className: 'dxp-btn dxp-sort-dir',
              type: 'button',
              'aria-label': sortDir === 'asc' ? text('sortAscending') : text('sortDescending'),
              title: sortDir === 'asc' ? text('sortAscending') : text('sortDescending'),
              onClick: toggleSortDir,
            }, sortDir === 'asc' ? '↑' : '↓'),
          ),
        )
        : null

      const table = sortedRows.length
        ? h('div', { className: 'dxp-table-scroll' },
          h('table', { className: 'dxp-table dxp-sessions-table' },
            h('thead', null,
              h('tr', null,
                sortHeader('session', text('colSession'), false),
                sortHeader('date', text('colDate'), false),
                sortHeader('input', text('colInput'), true, text('colInputTitle')),
                sortHeader('output', text('colOutput'), true),
                sortHeader('requests', text('colRequests'), true),
                sortHeader('tools', text('colTools'), true),
                sortHeader('cost', text('colCost'), true),
              ),
            ),
            h('tbody', null, sortedRows.slice(0, visibleCount).map((row) => h(Row, {
              key: row.id,
              row,
              pricing,
              usdRub,
              timeZone,
            }))),
          ),
        )
        : null

      const showMore = sortedRows.length > visibleCount
        ? h('div', { className: 'dxp-show-more' },
          h('button', {
            className: 'dxp-btn',
            type: 'button',
            onClick: () => setVisibleState((previous) => ({
              source: visibleScope,
              count: (previous.source === visibleScope ? previous.count : ROW_BATCH) + ROW_BATCH,
            })),
          }, text('showMore', { count: Math.min(ROW_BATCH, sortedRows.length - visibleCount) })),
        )
        : null

      const empty = data && !rows.length && !busy
        ? h('div', { className: 'dxp-notice' }, text('empty'))
        : null

      const emptyFiltered = data && rows.length && !sortedRows.length && !busy
        ? h('div', { className: 'dxp-notice', role: 'status' }, text('emptyFiltered'))
        : null

      const loading = !data && stats.state.status !== 'error'
        ? h('div', { className: 'dxp-notice', role: 'status' }, text('loading'))
        : null

      const footer = data && generatedAt > 0
        ? h('div', { className: 'dxp-foot' },
          h('span', null,
            text('generated') + ' ' +
              formatDay(generatedAt, timeZone) + ', ' + formatClock(generatedAt, timeZone),
          ),
        )
        : null

      return h('div', { className: 'dxp-root', 'aria-busy': busy ? 'true' : undefined },
        h('header', { className: 'dxp-head' },
          h('div', { className: 'dxp-head-inner' },
            h('div', { className: 'dxp-heading' },
              h('h1', { className: 'dxp-title' }, titleWithVersion(text('title'))),
              h('p', { className: 'dxp-sub' }, text('subtitle')),
            ),
            h('div', { className: 'dxp-head-side' },
              h('div', { className: 'dxp-controls' },
                h('button', {
                  className: 'dxp-btn dxp-btn-primary',
                  type: 'button',
                  onClick: stats.refreshLogs,
                  disabled: busy,
                }, text('refresh')),
                h('button', {
                  className: 'dxp-btn',
                  type: 'button',
                  onClick: stats.refreshRates,
                  disabled: busy,
                  title: text('ratesButtonTitle'),
                }, text('refreshRates')),
              ),
              h('p', { className: 'dxp-head-note', 'aria-live': 'polite' },
                data && data.throttled
                  ? text('throttledNotice', { seconds: count(data.retryAfterSeconds) })
                  : busy && data ? text('refreshing') : ''),
            ),
          ),
        ),
        h('div', { className: 'dxp-body' },
          h('div', { className: 'dxp-inner' },
            banner,
            sourceWarning,
            cards,
            missingNotice,
            partial,
        deadlineNotice,
        skippedUsageNotice,
            data && modelItems.length ? h(ModelSummary, { items: modelItems, period }) : null,
            toolbar,
            loading,
            empty,
            emptyFiltered,
            table,
            showMore,
            data
              ? h('section', { className: 'dxp-tech' },
                h('h2', { className: 'dxp-tech-title' }, text('methodTitle')),
                h(SourceInfo, { pricing, rate, timeZone, holidaysExpireSoon: data.holidaysExpireSoon === true }),
                h(TariffDetails, { pricing, timeZone, historicalKeys }),
              )
              : null,
            footer,
          ),
        ),
      )
    }

    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        try {
          console.error('[expenses-panel]', error)
        } catch (ignored) {
          /* журналирование не должно приводить к повторной ошибке */
        }
      }

      render() {
        if (this.state.failed) {
          return h('div', { className: 'dxp-root' },
            h('div', { className: 'dxp-notice' }, text('panelError')),
          )
        }
        return this.props.children
      }
    }

    const CSS = [
      '.dxp-root{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:14px;line-height:1.45}',
      '.dxp-head{display:block;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dxp-head-inner{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;flex-wrap:wrap;max-width:1200px;margin:0 auto;padding:12px 24px 10px}',
      '.dxp-heading{min-width:220px;max-width:760px}',
      '.dxp-title{margin:0;font-size:18px;font-weight:650;letter-spacing:-0.015em}',
      '.dxp-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-head-side{display:flex;flex-direction:column;align-items:flex-end;min-width:0}',
      '.dxp-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dxp-head-note{min-height:16px;margin:5px 0 0;max-width:420px;font-size:11px;color:var(--dsw-alias-label-secondary);text-align:right}',
      '.dxp-btn{height:36px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}',
      '.dxp-btn:hover:enabled{background:var(--dsw-alias-bg-layer-2)}',
      '.dxp-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-weight:600}',
      '.dxp-btn-primary:hover:enabled{background:var(--dsw-alias-brand-primary);filter:brightness(1.05)}',
      '.dxp-btn:disabled{opacity:0.55;cursor:default}',
      '.dxp-btn:focus-visible,.dxp-input:focus-visible,.dxp-select:focus-visible,.dxp-sort-btn:focus-visible,.dxp-tariffs-summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.dxp-body{flex:1 1 auto;min-height:0;overflow:auto}',
      '.dxp-inner{max-width:1200px;margin:0 auto;padding:18px 24px 32px}',
      '.dxp-rates{display:flex;flex-direction:column;gap:3px;margin-bottom:10px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-rates-line{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.dxp-rates-note{line-height:1.45}',
      '.dxp-rates-error{color:var(--dsw-alias-state-error-primary)}',
      '.dxp-tech{margin-top:18px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dxp-tech-title{margin:0 0 8px;font-size:13px;font-weight:600}',
      '.dxp-tariffs{margin:0 0 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.dxp-tariffs-summary{padding:9px 12px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.dxp-tariffs-body{padding:2px 12px 10px;overflow-x:auto}',
      '.dxp-tariff-table{width:100%;border-collapse:collapse;font-size:11.5px}',
      '.dxp-tariff-table th{padding:5px 8px;text-align:left;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.dxp-tariff-table td{padding:5px 8px;vertical-align:top;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dxp-tariff-model{white-space:nowrap;color:var(--dsw-alias-label-primary)}',
      '.dxp-tariff-rate{display:block;white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.dxp-tariff-note{margin:8px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:14px;margin-bottom:10px}',
      '.dxp-card{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:13px 15px 14px}',
      '.dxp-card-title{margin:0 0 8px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.dxp-metrics{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px}',
      '.dxp-metric{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.dxp-metric-label{font-size:12px;line-height:1.3;color:var(--dsw-alias-label-secondary);white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}',
      '.dxp-metric-value{font-size:15px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dxp-metric-cost{grid-column:1/-1;flex-direction:row;align-items:baseline;justify-content:space-between;gap:12px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.dxp-metric-cost .dxp-metric-value{font-size:22px;font-weight:650;letter-spacing:-0.02em}',
      '.dxp-model-section{margin:0 0 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:8px 14px 1px}',
      '.dxp-section-title{margin:0 0 6px;font-size:13px;font-weight:600}',
      '.dxp-model-table th{padding:6px 10px}',
      '.dxp-model-table td{padding:6px 10px}',
      '.dxp-table-scroll{overflow-x:auto}',
      '.dxp-model-cards{display:none}',
      '.dxp-show-more{display:flex;justify-content:center;margin:10px 0 14px}',
      '.dxp-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 8px;padding:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.dxp-mobile-sort{display:none}',
      '.dxp-input,.dxp-select{height:36px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;padding:0 10px}',
      '.dxp-input{min-width:220px;flex:1 1 260px;max-width:440px}',
      '.dxp-period{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-table{width:100%;border-collapse:collapse;font-size:13px}',
      '.dxp-table th{position:sticky;top:0;z-index:1;padding:9px 12px;text-align:left;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base);border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}',
      '.dxp-table th.dxp-th-num{text-align:right}',
      '.dxp-table td{padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);vertical-align:top}',
      '.dxp-table tbody tr:last-child td{border-bottom:none}',
      '.dxp-table tbody tr:hover td{background:var(--dsw-alias-bg-layer-2)}',
      '.dxp-row-error .dxp-session-meta{color:var(--dsw-alias-state-error-primary)}',
      '.dxp-th-num{text-align:right}',
      '.dxp-th-sort{user-select:none}',
      '.dxp-sort-btn{display:inline-flex;align-items:center;gap:3px;margin:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap}',
      '.dxp-sort-btn:hover{color:var(--dsw-alias-label-primary)}',
      '.dxp-sort-mark{font-size:9px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dxp-cell-session{min-width:200px;max-width:420px}',
      '.dxp-session-name{display:block;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dxp-session-meta{display:block;margin-top:2px;font-size:12px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dxp-date{display:block;white-space:nowrap}',
      '.dxp-date-time{display:block;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-cost{font-weight:600}',
      '.dxp-mobile-cost{display:none}',
      '.dxp-badge{display:inline-block;margin-left:6px;padding:0 5px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;color:var(--dsw-alias-state-warn-primary);font-size:10px;line-height:16px;vertical-align:1px;white-space:nowrap}',
      '.dxp-notice{padding:36px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:13px}',
      '.dxp-notice-inline{padding:6px 9px;margin-bottom:5px;text-align:left;font-size:12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}',
      '.dxp-notice-inline.dxp-source-warning{color:var(--dsw-alias-state-error-primary)}',
      '.dxp-banner{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-state-error-primary);font-size:12px}',
      '.dxp-foot{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:14px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
      '@media (min-width:1000px){',
      '.dxp-metrics{grid-template-columns:repeat(4,minmax(0,1fr))}',
      '}',
      '@media (max-width:1000px){',
      '.dxp-head-inner{padding:14px 16px}',
      '.dxp-inner{padding:14px 16px 28px}',
      '.dxp-head-side{width:100%;align-items:flex-start}',
      '.dxp-head-note{text-align:left;max-width:none}',
      '.dxp-toolbar{align-items:stretch}',
      '.dxp-mobile-sort{display:flex;align-items:center;gap:6px;flex:1 1 100%;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.dxp-mobile-sort .dxp-select{flex:1;min-width:0}',
      '.dxp-mobile-sort .dxp-sort-dir{padding:0 10px}',
      '.dxp-input{min-width:0;max-width:none}',
      '.dxp-table.dxp-sessions-table{display:block;width:100%;border-collapse:separate}',
      '.dxp-table.dxp-sessions-table thead{display:none}',
      '.dxp-table.dxp-sessions-table tbody{display:block}',
      '.dxp-table.dxp-sessions-table tr{display:flex;flex-direction:column;margin:0 0 10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.dxp-table.dxp-sessions-table td{display:flex;justify-content:space-between;align-items:baseline;gap:12px;width:auto;padding:3px 0;border:none;text-align:right}',
      '.dxp-table.dxp-sessions-table td::before{content:attr(data-label);color:var(--dsw-alias-label-secondary);font-size:12px;text-align:left;flex:0 0 auto}',
      '.dxp-table.dxp-sessions-table td.dxp-cell-session{display:block;text-align:left;padding:0 0 8px}',
      '.dxp-table.dxp-sessions-table td.dxp-cell-session::before{content:none}',
      '.dxp-table.dxp-sessions-table td.dxp-cost{display:none}',
      '.dxp-mobile-cost{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin:8px 0 2px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1);border-bottom:1px solid var(--dsw-alias-border-l1);font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dxp-mobile-cost-label{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
      '.dxp-mobile-cost-value{font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dxp-cell-session{min-width:0;max-width:none}',
      '.dxp-session-name{white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}',
      '.dxp-session-meta{white-space:normal;overflow:visible;text-overflow:clip;overflow-wrap:anywhere}',
      '.dxp-tariffs-body,.dxp-table-scroll{max-width:100%}',
      '}',
      '@media (max-width:640px){',
      '.dxp-head-inner{padding:12px}',
      '.dxp-inner{padding:12px 12px 24px}',
      '.dxp-controls{width:100%}',
      '.dxp-controls .dxp-btn{flex:1 1 auto}',
      '.dxp-input{flex:1 1 100%}',
      '.dxp-period{flex:1 1 auto}',
      '.dxp-select{flex:1}',
      '.dxp-cards{gap:10px;margin-bottom:12px}',
      '.dxp-model-section{padding:10px 12px 4px}',
      '.dxp-model-section .dxp-model-table{display:none}',
      '.dxp-model-cards{display:grid;gap:10px;padding:0 0 8px}',
      '.dxp-model-card{min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}',
      '.dxp-model-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:8px}',
      '.dxp-model-card-name{min-width:0;margin:0;font-size:13px;font-weight:600;line-height:1.3;overflow-wrap:anywhere}',
      '.dxp-model-card-cost-block{flex:0 0 auto;text-align:right}',
      '.dxp-model-card-cost-label{display:block;font-size:11px;line-height:1.3;color:var(--dsw-alias-label-secondary)}',
      '.dxp-model-card-cost{font-size:14px;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dxp-model-card-facts{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:5px 12px}',
      '.dxp-model-card-fact{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0;font-size:12px}',
      '.dxp-model-card-fact-label{color:var(--dsw-alias-label-secondary)}',
      '.dxp-model-card-fact-value{text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}',
      '.dxp-metric-cost .dxp-metric-value{font-size:20px}',
      '}',
    ].join('\n')

    function PanelPage() {
      return h(React.Fragment, null,
        h('style', { key: 'dxp-style' }, CSS),
        h(PanelBoundary, null, h(SpendPanel, null)),
      )
    }

    function PanelIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
        style: { display: 'block' },
      },
        h('path', { d: 'M3 8.5A2.5 2.5 0 0 1 5.5 6H17a4 4 0 0 1 4 4v6a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z' }),
        h('path', { d: 'M3 8.5V7.2A2.2 2.2 0 0 1 5.2 5H16' }),
        h('circle', { cx: 16.5, cy: 12.5, r: 1.15, fill: 'currentColor', stroke: 'none' }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = ctx.locale

        if (locale && typeof locale.register === 'function') {
          ctx.effect(() => {
            const disposers = []
            for (const id of ['en', 'ru']) {
              try {
                disposers.push(locale.register(NAMESPACE, id, TEXT))
              } catch (error) {
                /* словарь для этой локали уже занят — остаётся встроенный */
              }
            }
            return () => {
              for (const dispose of disposers) {
                try {
                  if (typeof dispose === 'function') dispose()
                } catch (error) {
                  /* повторное освобождение допустимо */
                }
              }
            }
          })
        }

        if (locale && typeof locale.bind === 'function') {
          try {
            boundTranslate = locale.bind(NAMESPACE)
          } catch (error) {
            boundTranslate = null
          }
        }

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_KEY,
          order: 20,
          label: () => titleWithVersion(text('nav')),
        }, PanelIcon))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_KEY,
        }, PanelPage))
      },
      __test: {
        aggregateRows,
        buildCsv,
        buildVisibleCsv,
        collectMissingModels,
        costWarning,
        collectHistoricalKeys,
        costOfUsage,
        csvCell,
        dayKeyInZone,
        deadlineNoticeText,
        filterRows,
        findModelPricing,
        formatClock,
        formatDay,
        formatEstimate,
        isAssumptionPrice,
        formatRub,
        formatTokens,
        modelLabel,
        modelSummary,
        modelSummaryForPeriod,
        peakRuleText,
        periodSummaryLabel,
        pricingFallbackText,
        rateSummary,
        useStats,
        STATS_DEADLINE_RETRY_MS,
        STATS_DEADLINE_MAX_RETRIES,
        rowHasHistorical,
        rowHasAssumption,
        scheduleFallbackText,
        sessionMeta,
        sourceFailureText,
        text,
        titleWithVersion,
        sortRows,
      },
    }
  },
})
