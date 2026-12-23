/**
 * Утилиты сетевых запросов с лимитами и таймаутами.
 * Вынесены из index.js.
 */

import { MAX_FETCH_BYTES, FETCH_TIMEOUT_MS, PRICING_URL, RATE_URL } from './constants.js'

function declaredContentLength(response) {
  const headers = response && response.headers
  if (!headers) return null
  const raw =
    typeof headers.get === 'function'
      ? headers.get('content-length')
      : headers['content-length'] ?? headers['Content-Length']
  if (raw === undefined || raw === null || raw === '') return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

async function readLimitedBody(response) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    // Без потокового тела размер можно проверить до чтения только по
    // объявленному content-length; иначе отказываемся от неограниченного
    // arrayBuffer(), чтобы не выделять память под произвольный ответ.
    const declared = declaredContentLength(response)
    if (declared === null) {
      throw new Error('ответ без потокового тела и без content-length')
    }
    if (declared > MAX_FETCH_BYTES) throw new Error('ответ слишком большой')
    if (typeof response.arrayBuffer !== 'function') {
      throw new Error('ответ не поддерживает чтение тела')
    }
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
