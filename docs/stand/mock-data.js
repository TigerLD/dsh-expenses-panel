(function () {
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  const tokens = (input, cacheRead, cacheWrite, output) => ({ input, cacheRead, cacheWrite, output })
  const emptyTotals = () => ({
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    toolCalls: 0,
    models: {},
  })
  const row = (overrides) => ({
    createdAt: now - 3 * day,
    lastActiveAt: now - 60 * 60 * 1000,
    folder: 'workspace',
    origin: null,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    requests: 0,
    toolCalls: 0,
    models: {},
    modelNames: [],
    today: emptyTotals(),
    skippedUsage: 0,
    error: null,
    ...overrides,
  })

  const legacy = {
    'before-peak-pricing': {
      peak: zero,
      offPeak: tokens(420000, 12000, 0, 31000),
    },
  }
  const historical = {
    'deepseek-v4-flash@2026-08-16': {
      peak: tokens(800000, 50000, 0, 90000),
      offPeak: tokens(120000, 0, 0, 15000),
    },
  }
  const current = {
    'deepseek-v4-pro': {
      peak: tokens(1200000, 800000, 100000, 250000),
      offPeak: tokens(350000, 120000, 0, 70000),
    },
  }
  const flash = {
    'deepseek-flash': {
      peak: tokens(600000, 180000, 0, 110000),
      offPeak: tokens(90000, 40000, 0, 22000),
    },
  }
  const foreign = {
    'other::deepseek-v4-flash': {
      peak: tokens(1000000, 250000, 0, 180000),
      offPeak: tokens(200000, 0, 0, 40000),
    },
  }

  const sessions = [
    row({
      id: 'long-session-with-a-very-long-identifier',
      title:
        'Очень длинное название сессии, которое не должно ломать вёрстку и должно оставаться читаемым даже на узком экране',
      folder: 'long-project-folder-name',
      modelNames: ['deepseek-v4-pro'],
      input: 1200000,
      cacheRead: 800000,
      cacheWrite: 100000,
      output: 250000,
      requests: 12,
      toolCalls: 7,
      models: current,
      today: {
        input: 1200000,
        cacheRead: 800000,
        cacheWrite: 100000,
        output: 250000,
        requests: 12,
        toolCalls: 7,
        models: current,
      },
    }),
    row({
      id: 'subagent-session',
      title: 'Подагент: аудит зависимостей',
      folder: 'workspace',
      origin: 'subagent',
      modelNames: ['deepseek-flash'],
      input: 600000,
      cacheRead: 180000,
      output: 110000,
      requests: 8,
      toolCalls: 5,
      models: flash,
    }),
    row({
      id: 'foreign-provider-session',
      title: 'Чужой провайдер',
      folder: 'workspace',
      modelNames: ['other/deepseek-v4-flash'],
      input: 1000000,
      cacheRead: 250000,
      output: 180000,
      requests: 6,
      toolCalls: 3,
      models: foreign,
    }),
    row({
      id: 'legacy-session',
      title: 'Сессия до 16.08.2026',
      folder: 'archive',
      modelNames: ['до введения пик/непик'],
      input: 420000,
      cacheRead: 12000,
      output: 31000,
      requests: 4,
      toolCalls: 2,
      models: legacy,
    }),
    row({
      id: 'historical-tariff-session',
      title: 'Исторический тариф',
      folder: 'archive',
      modelNames: ['deepseek-v4-flash (тариф с 16.08.2026)'],
      input: 920000,
      cacheRead: 50000,
      output: 105000,
      requests: 5,
      toolCalls: 1,
      models: historical,
      lastActiveAt: now - 5 * day,
    }),
    row({
      id: 'unreadable-session',
      title: 'Нечитаемый журнал',
      folder: 'broken',
      error: 'журнал недоступен',
      modelNames: [],
      lastActiveAt: now - 9 * day,
    }),
  ]

  const pricing = {
    source: 'https://api-docs.deepseek.com/quick_start/pricing.md',
    fetchedAt: now - 60 * 60 * 1000,
    live: true,
    error: null,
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
      'deepseek-v4-flash@2026-08-16': {
        cacheHit: { peak: 0.014, offPeak: 0.007 },
        cacheMiss: { peak: 0.44, offPeak: 0.22 },
        output: { peak: 1.32, offPeak: 0.66 },
        assumption: true,
      },
      'deepseek-v4-pro@2026-08-16': {
        cacheHit: { peak: 0.044, offPeak: 0.022 },
        cacheMiss: { peak: 1.32, offPeak: 0.66 },
        output: { peak: 3.96, offPeak: 1.98 },
        assumption: true,
      },
    },
    peakWindowsUtc: [[60, 240], [360, 600]],
    peakWeekdays: [1, 2, 3, 4, 5],
    peakWindowsConfirmed: true,
    peakWeekdaysConfirmed: true,
    peakHolidaysConfirmed: true,
    peakHolidaysApplied: true,
  }

  window.__MOCK_PAYLOAD__ = {
    generatedAt: now,
    today: new Date(now).toISOString().slice(0, 10),
    timezone: 'UTC',
    skippedUsage: 0,
    sessions,
    pricing,
    rate: {
      usdRub: 83.3603,
      date: '23.12.2026',
      source: 'https://www.cbr.ru/scripts/XML_daily.asp',
      fetchedAt: now - 60 * 60 * 1000,
      live: true,
      error: null,
    },
    holidaysExpireSoon: false,
    throttled: false,
    retryAfterSeconds: 0,
    ratesRefreshing: false,
  }
})()
