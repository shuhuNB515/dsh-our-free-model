/**
 * Contract tests for the extracted `src/api-routes.js` module (Issue #261):
 * verifies entry re-export parity, admission rejection, JSON body validation/caps,
 * unknown route handling, and settings sanitization without bootstrapping Cordis.
 *
 * Run: node --test scripts/api-routes-module-test.mjs
 */
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import * as entry from '../index.js'
import {
  ANNOUNCEMENT_VERSION,
  createApiRoutes,
  httpError,
  pick,
  sanitizeSettings,
} from '../src/api-routes.js'

async function call(handler, method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  const req = Object.assign(Readable.from(chunks), { method, url, headers: {} })
  let status = 0
  let headers = {}
  let raw = ''
  const res = {
    writeHead(code, nextHeaders) { status = code; headers = nextHeaders ?? {} },
    end(payload = '') { raw += String(payload) },
    once() {},
    removeListener() {},
  }
  await handler(req, res)
  return { status, headers, body: raw ? JSON.parse(raw) : null }
}

test('index.js re-exports the exact createApiRoutes and ANNOUNCEMENT_VERSION from src/api-routes.js', () => {
  assert.equal(entry.createApiRoutes, createApiRoutes)
  assert.equal(entry.ANNOUNCEMENT_VERSION, ANNOUNCEMENT_VERSION)
})

test('createApiRoutes enforces admission rejection, 404, invalid JSON 400, and body cap 413', async () => {
  const denied = createApiRoutes({ connection: { admit: () => ({ rejection: 401 }) } })
  const unauth = await call(denied, 'GET', '/api/our-free-model/engine/status')
  assert.equal(unauth.status, 401)
  assert.deepEqual(unauth.body, { error: 'unauthorized' })

  const open = createApiRoutes({ connection: { admit: () => ({}) } })
  const missing = await call(open, 'GET', '/api/our-free-model/does-not-exist')
  assert.equal(missing.status, 404)
  assert.deepEqual(missing.body, { error: 'not found' })

  const badJson = await call(open, 'POST', '/api/our-free-model/bench', '{not-json')
  assert.equal(badJson.status, 400)
  assert.match(badJson.body.error, /invalid JSON body/)

  const oversized = await call(open, 'POST', '/api/our-free-model/bench', 'x'.repeat(1024 * 1024 + 8))
  assert.equal(oversized.status, 413)
  assert.deepEqual(oversized.body, { error: 'request body too large' })
})

test('httpError, pick, and sanitizeSettings keep boundary coercion contracts', () => {
  const err = httpError(409, 'conflict')
  assert.equal(err.statusCode, 409)
  assert.equal(err.message, 'conflict')

  assert.deepEqual(pick({ a: 1, b: undefined, c: 3 }, ['a', 'b', 'c']), { a: 1, c: 3 })

  const coerced = sanitizeSettings(
    { probeIntervalMinutes: 0, feedPollMinutes: -5, defaultMaxTokens: 0, updateCheckHours: 0 },
    { probeIntervalMinutes: 20, feedPollMinutes: 45, defaultMaxTokens: 16384, updateCheckHours: 6 },
  )
  assert.equal(coerced.probeIntervalMinutes, 20)
  assert.equal(coerced.feedPollMinutes, 45)
  assert.equal(coerced.defaultMaxTokens, 16384)
  assert.equal(coerced.updateCheckHours, 0, 'zero updateCheckHours explicitly disables automatic checks')
})
