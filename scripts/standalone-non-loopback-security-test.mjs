import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveForwardBind } from '../src/forward.js'
import { normalizeAllowedOrigins, remoteStructuralRejection } from '../src/trust.js'
import { startStandalone } from '../packages/standalone/service.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-non-loopback-sec-'))
const silentLogger = { info() {}, warn() {}, error() {} }

function strongToken(prefix = 'ofm-admin-') {
  return `${prefix}${crypto.randomBytes(24).toString('base64url')}`
}

function runCli(args, env = {}, { killAfterStdout } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['packages/standalone/cli.mjs', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let killed = false
    const deadline = setTimeout(() => {
      proc.kill('SIGKILL')
      reject(new Error(`CLI timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 30_000)
    const maybeStop = () => {
      if (killAfterStdout && !killed && killAfterStdout.test(stdout)) {
        killed = true
        proc.kill('SIGTERM')
      }
    }
    proc.stdout.on('data', chunk => { stdout += chunk; maybeStop() })
    proc.stderr.on('data', chunk => { stderr += chunk })
    proc.once('error', error => { clearTimeout(deadline); reject(error) })
    proc.once('exit', (code, signal) => { clearTimeout(deadline); resolve({ code, signal, stdout, stderr }) })
  })
}

test.after(() => {
  fs.rmSync(scratch, { recursive: true, force: true })
})

test('resolveForwardBind keeps loopback default and only allows non-loopback on explicit opt-in', async () => {
  await assert.rejects(resolveForwardBind('0.0.0.0'), /loopback/)
  await assert.rejects(resolveForwardBind('::'), /loopback/)
  assert.equal(await resolveForwardBind('0.0.0.0', { allowNonLoopback: true }), '0.0.0.0')
  assert.equal(await resolveForwardBind('::', { allowNonLoopback: true }), '::')
  assert.equal(await resolveForwardBind('[::]', { allowNonLoopback: true }), '::')
  assert.equal(await resolveForwardBind('127.0.0.1'), '127.0.0.1')
})

test('normalizeAllowedOrigins and remoteStructuralRejection enforce Origin/Referer/CSRF boundaries', () => {
  const allowed = normalizeAllowedOrigins('https://ofm.example.com, http://nas.local:18900')
  assert.deepEqual([...allowed], ['https://ofm.example.com', 'http://nas.local:18900'])
  assert.throws(() => normalizeAllowedOrigins(['https://ofm.example.com/path']), /bare http\(s\) origin/)
  assert.throws(() => normalizeAllowedOrigins(['javascript:alert(1)']), /bare http\(s\) origin/)

  // Matching host passes
  assert.equal(remoteStructuralRejection({
    method: 'POST',
    headers: { host: '192.168.1.5:18900', origin: 'http://192.168.1.5:18900' },
  }, { allowedOrigins: allowed, requireOriginForMutation: true }), undefined)

  // Allowlisted HTTPS reverse-proxy origin passes
  assert.equal(remoteStructuralRejection({
    method: 'POST',
    headers: { host: '192.168.1.5:18900', origin: 'https://ofm.example.com' },
  }, { allowedOrigins: allowed, requireOriginForMutation: true }), undefined)

  // Cross-site and untrusted origins fail closed with 403
  assert.equal(remoteStructuralRejection({
    method: 'POST',
    headers: { host: '192.168.1.5:18900', origin: 'https://evil.example' },
  }, { allowedOrigins: allowed, requireOriginForMutation: true }), 403)

  assert.equal(remoteStructuralRejection({
    method: 'POST',
    headers: { host: '192.168.1.5:18900', 'sec-fetch-site': 'cross-site' },
  }, { allowedOrigins: allowed, requireOriginForMutation: true }), 403)

  // Cookie-authenticated mutation without Origin/Referer/Sec-Fetch-Site fails closed
  assert.equal(remoteStructuralRejection({
    method: 'POST',
    headers: { host: '192.168.1.5:18900' },
  }, { allowedOrigins: allowed, requireOriginForMutation: true }), 403)
})

test('startStandalone refuses non-loopback binds without opt-in or strong distinct adminToken', async () => {
  const noOptDir = path.join(scratch, 'no-opt')
  await assert.rejects(startStandalone({ dataDir: noOptDir, host: '0.0.0.0', refresh: false, logger: silentLogger }), /loopback/)
  assert.equal(fs.existsSync(noOptDir), false)

  const noTokenDir = path.join(scratch, 'no-token')
  await assert.rejects(
    startStandalone({ dataDir: noTokenDir, host: '0.0.0.0', allowNonLoopback: true, refresh: false, logger: silentLogger }),
    /adminToken/,
  )
  assert.equal(fs.existsSync(noTokenDir), false)

  const shortTokenDir = path.join(scratch, 'short-token')
  await assert.rejects(
    startStandalone({ dataDir: shortTokenDir, host: '0.0.0.0', allowNonLoopback: true, adminToken: 'too-short-secret', refresh: false, logger: silentLogger }),
    /adminToken/,
  )
  assert.equal(fs.existsSync(shortTokenDir), false)

  // Pre-seed settings.json with a known forwardKey and LAN key and verify adminToken collision fails closed
  const collideDir = path.join(scratch, 'collide-token')
  const sharedForwardKey = strongToken('ofm-')
  const sharedLanKey = strongToken('ofm-')
  fs.mkdirSync(collideDir, { recursive: true })
  fs.writeFileSync(path.join(collideDir, 'settings.json'), JSON.stringify({
    forwardKey: sharedForwardKey,
    standaloneLanKey: sharedLanKey,
  }))
  await assert.rejects(
    startStandalone({ dataDir: collideDir, host: '0.0.0.0', port: 0, allowNonLoopback: true, adminToken: sharedForwardKey, refresh: false, logger: silentLogger }),
    /distinct from the local inference forwardKey/,
  )
  await assert.rejects(
    startStandalone({ dataDir: collideDir, host: '0.0.0.0', port: 0, allowNonLoopback: true, adminToken: sharedLanKey, refresh: false, logger: silentLogger }),
    /distinct from the LAN relay key/,
  )
  assert.equal(fs.existsSync(path.join(collideDir, 'service.lock')), false)
})

test('opt-in non-loopback standalone enforces /healthz, strict key isolation, admin auth, and CSRF protection', async () => {
  const dataDir = path.join(scratch, 'live-non-loopback')
  const adminToken = strongToken('admin-')
  const service = await startStandalone({
    dataDir,
    host: '0.0.0.0',
    port: 0,
    allowNonLoopback: true,
    adminToken,
    allowedOrigins: ['https://ofm.example.com'],
    lanEnabled: true,
    lanPort: 0,
    refresh: false,
    logger: silentLogger,
  })
  try {
    assert.equal(service.nonLoopback, true)
    assert.equal(service.host, '0.0.0.0')
    assert.ok(!service.managementUrl.includes('#login='), 'non-loopback must not emit a bootstrap login fragment')
    assert.throws(() => service.createManagementBootstrap(), /Bootstrap URL login is disabled/)

    const persisted = JSON.parse(fs.readFileSync(service.keyFile, 'utf8'))
    const forwardKey = persisted.forwardKey
    const lanKey = persisted.standaloneLanKey
    assert.ok(forwardKey && lanKey, 'forwardKey and standaloneLanKey must both exist')
    assert.notEqual(forwardKey, adminToken)
    assert.notEqual(lanKey, adminToken)
    assert.notEqual(lanKey, forwardKey)

    // 1. Minimal unauthenticated /healthz (GET & HEAD) and fingerprint-free /health
    const hz = await fetch(`${service.url}/healthz`)
    assert.equal(hz.status, 200)
    assert.deepEqual(await hz.json(), { ok: true })
    const hzHead = await fetch(`${service.url}/healthz`, { method: 'HEAD' })
    assert.equal(hzHead.status, 200)
    const healthRes = await fetch(`${service.url}/health`)
    assert.equal(healthRes.status, 200)
    assert.deepEqual(await healthRes.json(), { ok: true })

    // 2. Local terminal login disabled on non-loopback
    const termRes = await fetch(`${service.url}/api/management/login/terminal`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: service.url,
        'sec-fetch-site': 'same-origin',
      },
      body: '{}',
    })
    assert.equal(termRes.status, 403)

    // 3. Unauthenticated management API returns 401
    assert.equal((await fetch(`${service.url}/api/management/summary`)).status, 401)

    // 4. Bidirectional key isolation:
    //    - forwardKey & lanKey CANNOT access management or mint a management session
    //    - adminToken CAN access management, CANNOT spend inference on /v1/models
    assert.equal((await fetch(`${service.url}/api/management/summary`, {
      headers: { authorization: `Bearer ${forwardKey}` },
    })).status, 401)
    assert.equal((await fetch(`${service.url}/api/management/summary`, {
      headers: { authorization: `Bearer ${lanKey}` },
    })).status, 401)
    assert.equal((await fetch(`${service.url}/api/management/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: service.url },
      body: JSON.stringify({ key: forwardKey }),
    })).status, 401)
    assert.equal((await fetch(`${service.url}/api/management/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: service.url },
      body: JSON.stringify({ key: lanKey }),
    })).status, 401)

    assert.equal((await fetch(`${service.url}/v1/models`, {
      headers: { authorization: `Bearer ${forwardKey}` },
    })).status, 200)
    assert.equal((await fetch(`${service.url}/v1/models`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })).status, 401)

    // 5. Bearer adminToken accesses management & privileged actions
    const adminSummary = await fetch(`${service.url}/api/management/summary`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })
    assert.equal(adminSummary.status, 200)

    // 6. Session cookie login with adminToken + strict CSRF/Origin checks
    const loginRes = await fetch(`${service.url}/api/management/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: service.url },
      body: JSON.stringify({ key: adminToken }),
    })
    assert.equal(loginRes.status, 200)
    const setCookie = loginRes.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    const sessionCookie = setCookie.split(';')[0]

    // Cross-origin CSRF rejected (403)
    const evilOrigin = await fetch(`${service.url}/api/management/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie, origin: 'https://evil.example' },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(evilOrigin.status, 403)

    // Cross-site Sec-Fetch-Site rejected (403)
    const crossSite = await fetch(`${service.url}/api/management/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie, 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(crossSite.status, 403)

    // Cookie mutation without Origin/Referer/Sec-Fetch-Site rejected (403)
    const noOrigin = await fetch(`${service.url}/api/management/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(noOrigin.status, 403)

    // Allowlisted reverse-proxy HTTPS origin succeeds (200) and pauses inference
    const proxyOrigin = await fetch(`${service.url}/api/management/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie, origin: 'https://ofm.example.com' },
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(proxyOrigin.status, 200)

    // /healthz STILL returns 200 { ok: true } even when inference is paused (enabled: false)
    const hzPaused = await fetch(`${service.url}/healthz`)
    assert.equal(hzPaused.status, 200)
    assert.deepEqual(await hzPaused.json(), { ok: true })

    // Same-origin mutation re-enables inference
    const sameOrigin = await fetch(`${service.url}/api/management/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: sessionCookie, origin: service.url },
      body: JSON.stringify({ enabled: true }),
    })
    assert.equal(sameOrigin.status, 200)
  } finally {
    await service.close()
  }
})

test('CLI fails closed without OFM_ADMIN_TOKEN and never leaks adminToken on non-loopback startup', async () => {
  const missingDir = path.join(scratch, 'cli-missing-token')
  const failRun = await runCli(
    ['--host', '0.0.0.0', '--port', '0', '--allow-non-loopback', '--no-refresh', '--no-native', '--data-dir', missingDir],
    { OFM_ADMIN_TOKEN: '' },
  )
  assert.notEqual(failRun.code, 0)
  assert.match(failRun.stderr, /adminToken/)
  assert.equal(fs.existsSync(missingDir), false)

  const okDir = path.join(scratch, 'cli-ok')
  const secret = strongToken('cli-secret-')
  const okRun = await runCli(
    ['--port', '0', '--no-refresh', '--no-native', '--data-dir', okDir],
    {
      OFM_HOST: '0.0.0.0',
      OFM_ALLOW_NON_LOOPBACK: '1',
      OFM_ADMIN_TOKEN: secret,
    },
    { killAfterStdout: /\/healthz/ },
  )
  assert.match(okRun.stdout, /\/healthz/)
  assert.ok(!okRun.stdout.includes(secret), 'CLI stdout must never echo OFM_ADMIN_TOKEN')
  assert.ok(!okRun.stderr.includes(secret), 'CLI stderr must never echo OFM_ADMIN_TOKEN')
  assert.ok(!okRun.stdout.includes('#login='), 'CLI stdout must not print a bootstrap login fragment on non-loopback')
})

test('container packaging enforces non-root user, /healthz healthcheck, and mandatory OFM_ADMIN_TOKEN', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8')
  const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8')
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8')

  assert.match(dockerfile, /^USER node$/m)
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/healthz/)
  assert.doesNotMatch(dockerfile, /OFM_ADMIN_TOKEN\s*=/)

  assert.match(dockerignore, /^\.git$/m)
  assert.match(dockerignore, /^node_modules$/m)

  assert.match(compose, /127\.0\.0\.1:18900:18900/)
  assert.match(compose, /OFM_ADMIN_TOKEN:\s*"\$\{OFM_ADMIN_TOKEN:\?/)
  assert.match(compose, /read_only:\s*true/)
  assert.match(compose, /no-new-privileges:true/)
  assert.match(compose, /\/healthz/)
})
