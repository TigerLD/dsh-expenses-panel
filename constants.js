/**
 * Константы тарифов, праздников и временных окон.
 * Вынесены из index.js для переиспользования и тестируемости.
 */

const PEAK_PRICING_START_UTC = Date.UTC(2026, 7, 16, 16, 0, 0) // 16.08.2026 16:00 UTC
const CURRENT_TARIFF_START_UTC = Date.UTC(2026, 8, 10, 4, 0, 0) // 10.09.2026 04:00 UTC

/**
 * Дата из первоначального анонса 10.09.2026 (04:00 UTC 14.09.2026), когда планировалась
 * маршрутизация deepseek-v4-pro на V4.1-Flash по ценам Flash. В тот же день в Change Log
 * DeepSeek уточнила, что V4 Pro продолжает работу после 14.09.2026 с прежней тарификацией,
 * а действующая страница цен указывает DeepSeek-V4-Pro-0813. В расчёте не применяется.
 */
const V4_PRO_FLASH_ROUTING_START_UTC = Date.UTC(2026, 8, 14, 4, 0, 0) // 14.09.2026 04:00 UTC

/** Пиковые интервалы в минутах UTC: 01:00–04:00 и 06:00–10:00. */
const DEFAULT_PEAK_WINDOWS = [[60, 240], [360, 600]]
/** Дни недели (0 — воскресенье) с пиковыми ценами: понедельник–пятница. */
const DEFAULT_PEAK_WEEKDAYS = [1, 2, 3, 4, 5]

/**
 * Праздничные дни КНР по официальным графикам Госсовета на 2026–2027 годы:
 * https://www.gov.cn/zhengce/zhengceku/202511/content_7047091.htm
 * https://www.gov.cn/zhengce/zhengceku/202611/content_7085102.htm
 * Даты сравниваются по пекинской дате (UTC+8): в праздничный день весь день
 * действует непиковый тариф. Для следующих лет список нужно дополнить.
 */
const CN_HOLIDAYS = new Set([
  '2026-01-01', '2026-01-02', '2026-01-03', '2026-02-15', '2026-02-16', '2026-02-17',
  '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06', '2026-05-01', '2026-05-02', '2026-05-03',
  '2026-05-04', '2026-05-05', '2026-06-19', '2026-06-20', '2026-06-21', '2026-09-25',
  '2026-09-26', '2026-09-27', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04',
  '2026-10-05', '2026-10-06', '2026-10-07', '2027-01-01', '2027-01-02', '2027-01-03',
  '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10',
  '2027-02-11', '2027-02-12', '2027-02-13', '2027-04-03', '2027-04-04', '2027-04-05',
  '2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05', '2027-06-09',
  '2027-09-15', '2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05',
  '2027-10-06', '2027-10-07',
])

/** Группа событий до введения схемы пик/непик. */
const BEFORE_PEAK_GROUP = 'before-peak-pricing'

/** Официальные провайдеры DeepSeek. */
const DEEPSEEK_DIRECT_PROVIDERS = new Set(['deepseek-account', 'deepseek-official'])
const UNKNOWN_PROVIDER = 'unknown-provider'
const MODEL_KEY_SEP = '::'

const PRICING_URL = 'https://api-docs.deepseek.com/quick_start/pricing.md'
const RATE_URL = 'https://www.cbr.ru/scripts/XML_daily.asp'
const PRICING_TTL_MS = 6 * 60 * 60 * 1000
const RATE_TTL_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 6000
const MAX_FETCH_BYTES = 2 * 1024 * 1024
const ERROR_COOLDOWN_MS = 5 * 60 * 1000
const TITLE_TTL_MS = 30 * 60 * 1000
const TITLE_MISSING_TTL_MS = 5 * 60 * 1000
const TITLE_ERROR_TTL_MS = 5 * 60 * 1000
const FORCED_REFRESH_MIN_INTERVAL_MS = 10 * 1000
const FORCED_RATES_MIN_INTERVAL_MS = 30 * 1000
const RECENT_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000
const RECENT_SESSION_REFRESH_MS = 5 * 60 * 1000
const READ_CONCURRENCY = 4
const SESSION_READ_TIMEOUT_MS = 10 * 1000

/** Базовые цены на случай недоступности официальной страницы. */
const BASELINE_PRICING = {
  source: PRICING_URL,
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
  peakWindowsUtc: DEFAULT_PEAK_WINDOWS,
  peakWeekdays: DEFAULT_PEAK_WEEKDAYS,
}

/** Базовый курс доллара ЦБ на случай недоступности cbr.ru. */
const BASELINE_RATE = {
  usdRub: 83.3603,
  date: '',
  source: RATE_URL,
}

/** Расширяемая история тарифов: [{ effectiveFromUtc, models }]. */
const TARIFF_HISTORY = [
  {
    effectiveFromUtc: PEAK_PRICING_START_UTC,
    assumption: true, // значения взяты из старой версии страницы/новостей; официальный архив недоступен (HTTP 429)
    models: {
      'deepseek-v4-flash': {
        cacheHit: { peak: 0.014, offPeak: 0.007 },
        cacheMiss: { peak: 0.44, offPeak: 0.22 },
        output: { peak: 1.32, offPeak: 0.66 },
      },
      'deepseek-v4-pro': {
        cacheHit: { peak: 0.044, offPeak: 0.022 },
        cacheMiss: { peak: 1.32, offPeak: 0.66 },
        output: { peak: 3.96, offPeak: 1.98 },
      },
    },
  },
]

export {
  PEAK_PRICING_START_UTC,
  CURRENT_TARIFF_START_UTC,
  DEFAULT_PEAK_WINDOWS,
  DEFAULT_PEAK_WEEKDAYS,
  CN_HOLIDAYS,
  BEFORE_PEAK_GROUP,
  DEEPSEEK_DIRECT_PROVIDERS,
  UNKNOWN_PROVIDER,
  MODEL_KEY_SEP,
  BASELINE_PRICING,
  BASELINE_RATE,
  TARIFF_HISTORY,
  PRICING_URL,
  RATE_URL,
  PRICING_TTL_MS,
  RATE_TTL_MS,
  FETCH_TIMEOUT_MS,
  MAX_FETCH_BYTES,
  ERROR_COOLDOWN_MS,
  TITLE_TTL_MS,
  TITLE_MISSING_TTL_MS,
  TITLE_ERROR_TTL_MS,
  FORCED_REFRESH_MIN_INTERVAL_MS,
  FORCED_RATES_MIN_INTERVAL_MS,
  RECENT_SESSION_WINDOW_MS,
  RECENT_SESSION_REFRESH_MS,
  READ_CONCURRENCY,
  SESSION_READ_TIMEOUT_MS,
  V4_PRO_FLASH_ROUTING_START_UTC,
}
