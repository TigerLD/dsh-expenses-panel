import test from 'node:test'
import assert from 'node:assert/strict'

import { fetchBytes, readLimitedBody } from '../fetch-utils.js'

test('readLimitedBody ограничивает размер тела и отменяет поток', async () => {
  let cancelled = false
  const response = {
    body: {
      getReader() {
        let sent = false
        return {
          async read() {
            if (sent) return { done: true }
            sent = true
            return { done: false, value: new Uint8Array(2 * 1024 * 1024 + 1) }
          },
          async cancel() {
            cancelled = true
          },
          releaseLock() {},
        }
      },
    },
  }
  await assert.rejects(readLimitedBody(response), /ответ слишком большой/)
  assert.equal(cancelled, true)
})

test('readLimitedBody ограничивает тело без потока (arrayBuffer)', async () => {
  const response = {
    headers: { get: () => '1' },
    async arrayBuffer() {
      return new Uint8Array(2 * 1024 * 1024 + 1).buffer
    },
  }
  await assert.rejects(readLimitedBody(response), /ответ слишком большой/)
})

test('readLimitedBody без потокового тела требует content-length', async () => {
  let read = false
  const response = {
    async arrayBuffer() {
      read = true
      return new Uint8Array(10).buffer
    },
  }
  await assert.rejects(readLimitedBody(response), /без потокового тела/)
  assert.equal(read, false)
})

test('readLimitedBody отклоняет слишком большой объявленный content-length до чтения', async () => {
  let read = false
  const response = {
    headers: { get: () => String(2 * 1024 * 1024 + 1) },
    async arrayBuffer() {
      read = true
      return new Uint8Array(1).buffer
    },
  }
  await assert.rejects(readLimitedBody(response), /ответ слишком большой/)
  assert.equal(read, false)
})

test('fetchBytes сообщает о не-2xx ответе', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 503 })
  try {
    await assert.rejects(fetchBytes('https://example.test/'), /HTTP 503/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchBytes прерывает запрос по таймауту', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (_url, options) =>
    new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('запрос прерван')
        error.name = 'AbortError'
        reject(error)
      })
    })
  try {
    const pending = fetchBytes('https://example.test/')
    t.mock.timers.tick(6000)
    await assert.rejects(pending, /запрос прерван/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
