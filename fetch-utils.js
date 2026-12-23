/**
 * Утилиты сетевых запросов с лимитами и таймаутами.
 * Вынесены из index.js.
 */

import { MAX_FETCH_BYTES, FETCH_TIMEOUT_MS, PRICING_URL, RATE_URL } from './constants.js'

async function readLimitedBody(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_FETCH_BYTES) throw new Error('ответ слишком большой')
    return buffer
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > MAX_FETCH_BYTES) {
        try {
          await reader.cancel()
        } catch (error) {
          /* поток уже закрыт */
        }
        throw new Error('ответ слишком большой')
      }
      chunks.push(chunk)
    }
  } finally {
    try {
      reader.releaseLock?.()
    } catch (error) {
      /* освобождение блокировки не должно скрывать исходную ошибку */
    }
  }
  return Buffer.concat(chunks)
}

async function fetchBytes(url) {
  if (typeof fetch !== 'function') throw new Error('fetch недоступен')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      headers: {
        accept: 'text/plain, application/xml, */*',
        'user-agent': 'DSH-expenses-panel/1.0',
      },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return await readLimitedBody(response)
  } finally {
    clearTimeout(timer)
  }
}

export { readLimitedBody, fetchBytes, PRICING_URL, RATE_URL }