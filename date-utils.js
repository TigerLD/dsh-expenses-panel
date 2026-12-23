/**
 * Утилиты дат/времени.
 * Вынесены из index.js и client.js для переиспользования.
 */

function pad(value) {
  return value < 10 ? '0' + value : String(value)
}

export function dayKey(time) {
  const date = new Date(typeof time === 'number' && Number.isFinite(time) ? time : Date.now())
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
}

export function localDayBounds(time) {
  const start = new Date(time)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start.getTime())
  end.setDate(end.getDate() + 1)
  return { start: start.getTime(), end: end.getTime() }
}

export function hostTimeZone() {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone ? zone : null
  } catch (error) {
    return null
  }
}

export function beijingDayKey(time) {
  const date = new Date(time + 8 * 60 * 60 * 1000)
  return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate())
}

export function formatUtcMinutes(minutes) {
  const total = Math.max(0, Math.round(minutes))
  return pad(Math.floor(total / 60) % 24) + ':' + pad(total % 60)
}

export function formatLocalMinutes(minutes, timeZone) {
  const now = new Date()
  const date = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0,
      Math.round(minutes),
    ),
  )
  return formatClock(date.getTime(), timeZone)
}

function formatClock(time, timeZone) {
  const date = new Date(time)
  if (Number.isNaN(date.getTime())) return ''
  try {
    const formatter = new Intl.DateTimeFormat('ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    })
    return formatter.format(date)
  } catch (error) {
    return ''
  }
}

export function dayKeyInZone(timeZone, time) {
  const now = time === undefined ? new Date() : new Date(time)
  const key = timeZone || ''
  try {
    const formatter = new Intl.DateTimeFormat('ru-RU', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    })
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
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
}