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
