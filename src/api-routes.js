/**
 * Browser-facing JSON API routes, settings sanitization, and summary projections
 * extracted from the plugin entry module (Issue #261).
 *
 * Keeps `index.js` focused on Cordis lifecycle wiring while preserving the exact
 * dependency-injected `createApiRoutes(deps)` contract and re-export surface.
 *
 * @module src/api-routes.js
 */

import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolveTls } from './tls.js'
import { externalUrl, openExternal } from './open-external.js'
import { ROUTE_MAIN, ROUTE_REGION } from './adapter.js'
import { publicModelVisibility, validateModelVisibility, visibilityLaneOf, isModelHiddenByGroup, isModelHiddenByLane, isModelHiddenByAllowlist, hiddenIdsFor, visibleIdsFor } from './store.js'
import { normalizeChannelPreferences } from './channel-preferences.js'
import { isEacEntry, isKiloEntry } from './catalog.js'
import { pausedProvider, pausedSelection, EAC_PAUSED, eacUnavailable } from './eac-compat.js'
import { CODE, UpstreamError } from './http.js'
import { outletLabel, normalizeSubscriptionInterval, setFreeLaneProxies, setFreeLaneMaxTries, freeLaneProxyActive, freeLaneExitSnapshot, clearLaneExits, laneProxyEcho, maskProxyUrl } from './egress.js'
import { directFetch, eacNetworkDiagnostics } from './eac.js'
import { eacLoginFailure } from './eac-login.js'
import { budgetLadder } from './effort.js'
import { readPerf, readSeries, siteRootFor, modelAvailability } from './model-test.js'
import { normalizeUpdateSource } from './updater.js'
import { rejectionFor, isLoopbackHost } from './trust.js'
import { isAggregateEntry, freshEacAuthorization, visibleModelRows } from './aggregate.js'
import { isComboEntry, listedComboMembers, normalizeCombos } from './combos.js'
import { isUserProvider, listProviders, eacModelPreview, customProvidersOf, publicKeyList } from './providers/index.js'
import { saverConfig } from './token-saver.js'
import { CAVEMAN_LEVELS, PONYTAIL_LEVELS } from './token-saver.js'
import { probeHeadroom } from './token-saver/headroom.js'
import { OPTIMIZATIONS } from './local-optimize.js'
import { isSubscriptionEntry } from './subscription-adapter.js'
import { createGatewayKey, listGatewayKeys, revokeGatewayKey } from './gateway-keys.js'
import { nativeMarketStatus, nativeMarketRow, isNativeMarketInstallation, installNativeMarketRow, uninstallNativeMarketRow, setNativeMarketEnabled } from './native-market.js'
import { workbenchHttpFailure, serveCandidateRpc, isCandidatePageResource } from './plugin-platform/dist/host.mjs'
import { DISCLAIMER, DISCLAIMER_VERSION, disclaimerAcknowledged } from './disclaimer.js'
import { createLeaderboardApi } from './leaderboard/api.mjs'
import { buildStats } from './core.js'

/** Where the plugin's own announcement copy lives; bump it to re-announce. */
export const ANNOUNCEMENT_VERSION = '2026-12-23.1'

export function httpError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/**
 * Coerce the settings a timer or the wire reads.
 *
 * The settings page's own cleared input field posts `0`: on the output ceiling
 * that read as `min(model capacity, 0)` and every turn came back capped at the
 * 512-token floor, and on a period it asked for a probe round a minute. A value
 * that is not a positive number is "the user did not set one", so it falls back
 * to what ships rather than being clamped into an extreme.
 */
export function sanitizeSettings(patch, current) {
  const next = { ...patch }
  const positive = (key, fallback) => {
    if (next[key] === undefined) return
    const value = Number(next[key])
    next[key] = Number.isFinite(value) && value > 0 ? Math.trunc(value) : (Number(current[key]) || fallback)
  }
  positive('probeIntervalMinutes', 15)
  positive('feedPollMinutes', 30)
  positive('defaultMaxTokens', 32768)
  if (next.autoProbeModels !== undefined) next.autoProbeModels = next.autoProbeModels === true
  for (const key of ['tlsCertPath', 'tlsKeyPath']) {
    if (next[key] === undefined) continue
    if (typeof next[key] !== 'string' || next[key].length > 2048 || /[\u0000-\u001f]/.test(next[key])) {
      throw httpError(400, `${key} must be a string without control characters`)
    }
    next[key] = next[key].trim()
    if (next[key] !== '' && !path.isAbsolute(next[key])) throw httpError(400, `${key} must be an absolute path`)
  }
  const tlsCertPath = next.tlsCertPath ?? current.tlsCertPath ?? ''
  const tlsKeyPath = next.tlsKeyPath ?? current.tlsKeyPath ?? ''
  if ((tlsCertPath === '') !== (tlsKeyPath === '')) {
    throw httpError(400, 'TLS needs both a certificate and a key path')
  }
  if (tlsCertPath !== '' && tlsKeyPath !== '') {
    try {
      resolveTls({ tlsCertPath, tlsKeyPath }, { env: {} })
    } catch (error) {
      throw httpError(400, `TLS material is unusable (${String(error?.code ?? error?.message ?? error)})`)
    }
  }
  if (next.updateCheckHours !== undefined) {
    // Zero is a real answer here: it means "stop checking for updates".
    const hours = Number(next.updateCheckHours)
    next.updateCheckHours = Number.isFinite(hours) && hours >= 0 ? Math.trunc(hours) : (Number(current.updateCheckHours) || 6)
  }
  if (next.updateSource !== undefined) next.updateSource = normalizeUpdateSource(next.updateSource)
  if (next.freeLane !== undefined) {
    // The lane's exits are addresses the egress layer validates on save: a typo
    // must fail the write, not the first turn. `proxies` is the pool; `proxyUrl`
    // is the pre-pool single-address field and is folded in when the list is
    // empty, so an older settings file keeps working.
    const incoming = next.freeLane
    const merged = { ...(current.freeLane ?? {}), ...(incoming && typeof incoming === 'object' ? incoming : {}) }
    const proxyUrl = String(merged.proxyUrl ?? '').trim()
    const rawProxies = Array.isArray(merged.proxies) ? merged.proxies : []
    const proxies = rawProxies.map(entry => String(entry ?? '').trim()).filter(entry => entry !== '')
    const effective = proxies.length > 0 ? proxies : (proxyUrl === '' ? [] : [proxyUrl])
    // `setFreeLaneProxies` throws on an address it cannot parse, which is the
    // intended contract: a typo must fail the write. It has to fail as a 400,
    // though — the generic handler maps a bare throw to 500, and "500" tells the
    // user the plugin broke rather than that their address is wrong.
    try {
      setFreeLaneProxies(effective)
    } catch (error) {
      throw httpError(400, String(error?.message ?? error))
    }
    const maxTries = Number(merged.maxTries)
    const tries = Number.isFinite(maxTries) ? Math.min(8, Math.max(1, Math.trunc(maxTries))) : 3
    setFreeLaneMaxTries(tries)
    next.freeLane = { ...merged, proxies, proxyUrl, maxTries: tries }
  }
  return next
}

/**
 * The settings page's HTTP surface.
 *
 * Every route runs the trust fence first: the connection service's own
 * admission when the composition mounts it (the same check the kernel applies
 * to `/api`), otherwise the structural replica in src/trust.js. The plugin's
 * prefix outranks `/api` in webServer's longest-prefix dispatch, so without
 * this fence these routes would answer callers the app itself would refuse.
 */
/** The fixed failure classes the pool proxy may surface to the client. */
const POOL_REASONS = new Set(['no-lane', 'gateway-status', 'malformed', 'unreachable'])

// ── per-model performance figures ─────────────────────────────────────────────
// The roster asks for these on every mount, and they are hourly samples: a
// minute of staleness costs nothing, while an outbound hop per page load is
// pure load on the site. The in-flight promise is shared as well, so a burst of
// mounts costs one request rather than one each.
const PERF_FRESH_MS = 60_000
let perfCache = { at: 0, data: null }
let perfPending = null
function perfSnapshot(root, fetchImpl) {
  if (root === null || root === undefined) return Promise.resolve({ models: {} })
  if (perfCache.data !== null && Date.now() - perfCache.at < PERF_FRESH_MS) return Promise.resolve(perfCache.data)
  if (perfPending !== null) return perfPending
  perfPending = readPerf({ root, fetch: fetchImpl })
    .then(data => {
      // Only a non-empty answer is worth keeping: caching "the site did not
      // answer" would hide a recovery for a full minute.
      if (Object.keys(data.models).length > 0) perfCache = { at: Date.now(), data }
      return data
    })
    .finally(() => { perfPending = null })
  return perfPending
}

// Only public registry IDs belong in the statistics request. Local installs,
// store records and their configuration stay inside the host.
async function readMarketStats(client, registry) {
  const ids = [...new Set((registry?.plugins ?? []).map(row => row.id))]
  const batches = []
  for (let start = 0; start < ids.length; start += 100) batches.push(ids.slice(start, start + 100))
  const chunks = await Promise.all(batches.map(async batch => {
    try { return await client?.stats(batch) ?? { reason: 'endpoint-unconfigured' } }
    catch { return { reason: 'unavailable' } }
  }))
  const items = chunks.flatMap((chunk, index) => {
    const rows = new Map((Array.isArray(chunk.items) ? chunk.items : []).map(row => [row?.itemId, row]))
    return batches[index].map(itemId => {
      const row = rows.get(itemId)
      if (row?.known === true) return { ...row, freshness: chunk.freshness ?? 'unknown' }
      return {
        itemId, known: false, reason: row?.reason ?? chunk.reason ?? 'unavailable',
        sampledAt: chunk.sampledAt ?? null, likeCount: null, liked: null, downloads: null,
        weekDownloads: null, weekUses: null, recommendedAt: null, updatedAt: null, externalMagpieUsers: null,
      }
    })
  })
  return {
    items,
    freshness: chunks.some(chunk => chunk.freshness === 'stale') ? 'stale'
      : chunks.length && chunks.every(chunk => chunk.freshness === 'fresh') ? 'fresh' : 'unknown',
    sampledAt: chunks.map(chunk => chunk.sampledAt).filter(Boolean).sort().at(-1) ?? null,
  }
}

export function createApiRoutes(deps) {
  const leaderboardApi = createLeaderboardApi(deps.leaderboard)
  return async function handler(req, res, peer) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const marker = '/api/our-free-model'
    const markerAt = url.pathname.indexOf(marker)
    const apiPrefix = markerAt >= 0 ? url.pathname.slice(0, markerAt + marker.length) : marker
    const routePath = url.pathname.slice(markerAt >= 0 ? apiPrefix.length : 0).replace(/\/+$/, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()
    const studio = routePath === '/studio' || routePath.startsWith('/studio/') ? deps.studio?.() : null
    if (studio) return studio.handle(req, res, peer, deps.connection, deps.onAdmissionRejection)
    const rejection = rejectionFor(req, deps.connection, deps.onAdmissionRejection, peer)
    const send = (status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
    }
    // Sandboxed extension assets carry a per-run HMAC capability in their path.
    // They have an opaque origin and cannot send the host's authentication.
    // The engine validates the capability and serves only that plugin's files.
    const pluginAsset = ['GET', 'HEAD'].includes(method)
      && /^\/engine\/ui\/_magpie\/plugin\/[a-f0-9]{32}\/[^?]+$/.test(routePath)
    const nativePageAsset = ['GET', 'HEAD'].includes(method) && routePath.startsWith('/native/') && isCandidatePageResource(routePath.slice('/native/'.length))
    if (pluginAsset && !deps.optionalWorkbench && deps.magpieEngine?.status().state !== 'ready') {
      return send(503, { error: 'Model workspace is unavailable' })
    }
    if (rejection !== undefined && !pluginAsset && !nativePageAsset) return send(rejection, {
      error: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'admission unavailable' : 'forbidden',
    })
    try {
      if (routePath.startsWith('/native/')) return await serveCandidateRpc(deps.nativeCandidate, req, res, routePath.slice('/native/'.length))
      if (routePath === '/leaderboard' || routePath.startsWith('/leaderboard/')) {
        const suffix = routePath.slice('/leaderboard'.length) || '/'
        const result = await leaderboardApi.dispatch({ method, path: suffix, query: url.searchParams, readBody: () => readJson(req) })
        return send(result.status, result.body)
      }
      if (routePath === '/engine/optional' && method === 'GET') {
        if (!deps.optionalWorkbench) {
          const retired = deps.magpieEngine?.status?.().retired === true
          return send(retired ? 410 : 503, { error: retired ? 'MAGPIE_ENGINE_RETIRED' : 'MAGPIE_OPTIONAL_NOT_AVAILABLE' })
        }
        return send(200, await deps.optionalWorkbench.snapshot())
      }
      if (routePath.startsWith('/engine/optional/') && method === 'POST') {
        if (!deps.optionalWorkbench) {
          const retired = deps.magpieEngine?.status?.().retired === true
          return send(retired ? 410 : 503, { error: retired ? 'MAGPIE_ENGINE_RETIRED' : 'MAGPIE_OPTIONAL_NOT_AVAILABLE' })
        }
        const input = await readJson(req), controller = new AbortController(), abort = () => controller.abort()
        req.once('aborted', abort); res.once('close', abort)
        try { return send(200, await deps.optionalWorkbench.dispatch(routePath.slice('/engine/optional/'.length), input, { signal: controller.signal })) }
        finally { req.removeListener('aborted', abort); res.removeListener('close', abort) }
      }
      if (routePath === '/engine/status' && method === 'GET') {
        return send(200, { ...(deps.magpieEngine?.status() ?? { state: 'unavailable', available: false }), optional: deps.optionalWorkbench !== undefined })
      }
      if (routePath === '/engine/start' && method === 'POST') {
        if (deps.optionalWorkbench) return send(200, (await deps.optionalWorkbench.dispatch('enable')).status)
        if (!deps.magpieEngine) return send(503, { error: 'Model workspace is unavailable' })
        if (deps.magpieEngine.status().retired) return send(410, { error: 'MAGPIE_ENGINE_RETIRED' })
        await deps.magpieEngine.start()
        await deps.magpieModels?.refresh()
        deps.onEngineStarted?.()
        return send(200, deps.magpieEngine.status())
      }
      if (routePath === '/engine/refresh' && method === 'POST') {
        if (deps.optionalWorkbench) return send(200, await deps.optionalWorkbench.snapshot())
        if (!deps.magpieEngine) return send(503, { error: 'Model workspace is unavailable' })
        await deps.magpieModels?.refresh()
        return send(200, { ok: true })
      }
      if (routePath === '/engine/ui' || routePath.startsWith('/engine/ui/')) {
        if (!deps.magpieEngine) return send(503, { error: 'Model workspace is unavailable' })
        // Authentication above applies to every asset and engine operation.
        if (routePath === '/engine/ui' && !url.pathname.endsWith('/')) {
          res.writeHead(302, { location: `${apiPrefix}/engine/ui/` + url.search })
          return res.end()
        }
        res.once?.('finish', () => {
          if (!deps.optionalWorkbench && method === 'POST') void deps.magpieModels?.refresh().catch(() => {})
        })
        const upstreamPath = url.pathname.slice(`${apiPrefix}/engine/ui`.length) || '/'
        if (deps.optionalWorkbench) return await deps.optionalWorkbench.withConnection(connection => deps.magpieEngine.proxy(req, res, upstreamPath + url.search, { connection }))
        return await deps.magpieEngine.proxy(req, res, upstreamPath + url.search)
      }
      if (method === 'GET' && routePath === '/summary') {
        return send(200, buildSummary(deps))
      }
      if (method === 'GET' && routePath === '/stats') {
        return send(200, buildStats(deps.stats.get(), deps.catalog()))
      }
      if (method === 'GET' && routePath === '/quota' && deps.quota) {
        return send(200, await deps.quota.view())
      }
      if (method === 'POST' && routePath === '/quota/refresh' && deps.quota) {
        const body = (await readJson(req)) ?? {}
        const controller = new AbortController()
        const abort = () => controller.abort()
        req.once('aborted', abort)
        res.once('close', abort)
        try {
          await deps.quota.refresh({ signal: controller.signal,
            includeSubscriptions: body?.includeSubscriptions !== false,
            includeNative: body?.includeNative !== false,
            includeLegacy: body?.includeLegacy !== false })
          if (!controller.signal.aborted) return send(200, await deps.quota.view())
          return
        } finally {
          req.removeListener('aborted', abort)
          res.removeListener('close', abort)
        }
      }
      if (method === 'POST' && routePath === '/quota/settings' && deps.quota) {
        deps.quota.setSettings(await readJson(req))
        return send(200, await deps.quota.view())
      }
      // Per-model performance figures for the roster's cards. The site's own
      // metrics endpoint is public but sends no CORS headers, so the page
      // cannot call it directly — this is the server-side hop. One request
      // answers every model, and the map holds only models whose figure is
      // trustworthy (see src/model-test.js); an absent model draws no strip.
      //
      // Cached for a minute and de-duplicated while in flight: the roster asks
      // on every mount, and the figures are hourly samples — a fresh outbound
      // request per page load buys nothing but load on the site.
      if (method === 'GET' && routePath === '/perf') {
        const credential = deps.sealedCredential?.() ?? null
        const root = siteRootFor(credential?.base)
        return send(200, await perfSnapshot(root, deps.perfFetch ?? directFetch))
      }
      // One model's hourly trend series, for the charts behind 详情. Separate
      // from `/perf` because it is per model: the roster would otherwise pay
      // twelve requests to draw twelve strips nobody has expanded yet.
      if (method === 'GET' && routePath === '/perf/series') {
        const modelId = url.searchParams.get('model') ?? ''
        const credential = deps.sealedCredential?.() ?? null
        const root = siteRootFor(credential?.base)
        const series = await readSeries({ root, modelId, fetch: deps.perfFetch ?? directFetch })
        return send(200, series === null ? { series: null } : series)
      }
      if (method === 'GET' && routePath === '/outlet') {
        return send(200, await deps.outletStatus())
      }
      if (routePath === '/subscriptions' || routePath.startsWith('/subscriptions/')) {
        const action = routePath.slice('/subscriptions'.length)
        const mutations = { '/import': 'import', '/import-local': 'importLocal', '/quota': 'refreshQuota',
          '/enabled': 'setEnabled', '/remove': 'remove' }
        if (!(method === 'GET' && (action === '' || action === '/discover'))
          && !(method === 'POST' && Object.hasOwn(mutations, action))) {
          return send(404, { error: 'not found' })
        }
        if (!deps.subscriptions) return send(503, { error: 'Subscription support is unavailable' })
        if (method === 'GET') {
          return send(200, { accounts: action === '/discover'
            ? await deps.subscriptions.discover() : deps.subscriptions.list() })
        }
        const body = await readJson(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw httpError(400, 'Invalid subscription request')
        }
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once?.('close', abort)
        try {
          await deps.subscriptions[mutations[action]](action === '/quota'
            ? { id: body.id, signal: controller.signal } : body)
          if (action !== '/quota') deps.onSubscriptionsChanged?.()
          if (!controller.signal.aborted) return send(200, { accounts: deps.subscriptions.list() })
          return
        } finally { res.removeListener?.('close', abort) }
      }
      // ── the aggregate lane ─────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/providers') {
        const id = url.searchParams.get('id')
        if (id !== null && id !== '') {
          if (pausedProvider(id.trim())) throw eacUnavailable()
          const provider = deps.providers.get(id)
          if (provider === null || provider.id === 'ofm_local' || !isUserProvider(provider)) return send(404, { error: `unknown provider "${id}"` })
          return send(200, { provider, configured: deps.providers.configured().providers[provider.id] ?? null })
        }
        return send(200, { registry: deps.providers.registry(), configured: deps.providers.configured() })
      }
      if (method === 'POST' && ['/providers', '/providers/remove', '/providers/test', '/providers/discover', '/providers/custom', '/providers/custom/remove'].includes(routePath)) {
        const body = await readJson(req)
        const id = body?.providerId
        if (pausedProvider(String(id ?? '').trim())) throw eacUnavailable()
        if (routePath === '/providers/custom') return send(200, { ok: true, aggregate: await deps.providers.saveCustom(body) })
        if (routePath === '/providers/custom/remove') return send(200, { ok: true, aggregate: await deps.providers.removeCustom(id) })
        if (routePath === '/providers') return send(200, { ok: true, aggregate: await deps.providers.save(body) })
        if (routePath === '/providers/remove') return send(200, { ok: true, aggregate: await deps.providers.remove(id) })
        if (routePath === '/providers/test') return send(200, await deps.providers.test(id))
        return send(200, await deps.providers.discover(id))
      }
      // ── fallback chains ────────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/combos') {
        return send(200, deps.combos.list())
      }
      if (method === 'POST' && routePath === '/combos') {
        const body = await readJson(req)
        return send(200, { ok: true, ...await deps.combos.save(body) })
      }
      if (method === 'POST' && routePath === '/combos/import') {
        return send(200, { ok: true, ...await deps.combos.import(await readJson(req)) })
      }
      if (method === 'POST' && routePath === '/combos/preview') {
        return send(200, deps.combos.preview(await readJson(req)))
      }
      // ── token savers ───────────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/token-saver') {
        return send(200, deps.tokenSaver.get())
      }
      if (method === 'POST' && routePath === '/token-saver') {
        const body = await readJson(req)
        return send(200, { ok: true, tokenSaver: await deps.tokenSaver.set(body) })
      }
      if (method === 'POST' && routePath === '/token-saver/headroom-test') {
        const body = await readJson(req).catch(() => ({}))
        // The URL to test is the one on the form, which may not be saved yet —
        // testing the stored value here would answer a question the page is not
        // asking. Fall back to the stored one when the body carries nothing.
        const url = typeof body?.url === 'string' && body.url.trim() !== ''
          ? body.url.trim()
          : deps.settings.get().tokenSaver?.headroom?.url ?? ''
        const result = await probeHeadroom(url, { timeoutMs: 5000 })
        return send(200, result)
      }
      // ── the five local answers ─────────────────────────────────────────────
      if (method === 'GET' && routePath === '/local-optimize') {
        return send(200, deps.localOptimize.get())
      }
      if (method === 'POST' && routePath === '/local-optimize') {
        const body = await readJson(req)
        return send(200, { ok: true, localOptimize: await deps.localOptimize.set(body) })
      }
      // ── connection recipes ─────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/clients') {
        return send(200, deps.clients())
      }
      if (method === 'GET' && routePath === '/meta') {
        return send(200, { ...deps.meta(), feed: { fetchedAt: deps.announcements.view().fetchedAt, source: deps.announcements.view().source, error: deps.announcements.view().error }, update: deps.update.status() })
      }
      if (method === 'POST' && routePath === '/reload-notice/ack') {
        const body = await readJson(req)
        const at = body?.at
        const current = Number(deps.settings.get().reloadedAt ?? 0)
        // Only the timestamp this process announced may be acknowledged: an
        // older page or a hand-written request must not pre-mark a future
        // reload as seen.
        if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0 || at !== current) {
          return send(400, { error: 'at must match the current reloadedAt' })
        }
        deps.settings.update({ reloadNoticeSeen: at })
        deps.settings.flush()
        if (deps.settings.writeFailed === true) return send(500, { error: 'could not persist settings' })
        return send(200, { ok: true, reloadNoticeSeen: at })
      }
      if (method === 'POST' && routePath === '/eac/login/start') {
        const started = await deps.eacAuth.start()
        if (started.error !== undefined) deps.logger?.warn?.(`our-free-model: eac login start failed (${started.error}${started.detail ? `: ${started.detail}` : ''})`)
        const failure = eacLoginFailure(started)
        return send(failure.status, failure.body)
      }
      if (method === 'POST' && routePath === '/eac/login/open') {
        const result = eacLoginFailure(await deps.eacAuth.open(url.searchParams.get('link') ?? ''))
        return send(result.status, result.body)
      }
      if (method === 'GET' && routePath === '/eac/login/poll') {
        const polled = await deps.eacAuth.poll(url.searchParams.get('link') ?? '')
        if (polled.error !== undefined) deps.logger?.warn?.(`our-free-model: eac login poll failed (${polled.error}${polled.detail ? `: ${polled.detail}` : ''})`)
        const failure = eacLoginFailure(polled)
        return send(failure.status, failure.body)
      }
      if (method === 'POST' && routePath === '/eac/login/cancel') {
        const cancelled = deps.eacAuth.cancel(url.searchParams.get('link') ?? '')
        return send(cancelled.error === undefined ? 200 : 400, cancelled)
      }
      if (method === 'GET' && routePath === '/eac/status') {
        return send(200, await deps.eacAuth.status())
      }
      if (method === 'GET' && routePath === '/eac/diagnostics') {
        const auth = await deps.eacAuth.status()
        return send(200, eacNetworkDiagnostics({ auth, settings: deps.settings.get(), egress: deps.egressInfo?.() }))
      }
      if (method === 'POST' && routePath === '/eac/logout') {
        return send(200, await deps.eacAuth.logout())
      }
      if (method === 'POST' && routePath === '/open-external') {
        const target = externalUrl((await readJson(req))?.url)
        if (target === null) return send(400, { error: 'bad-url' })
        let opened = false
        try { opened = await (deps.openExternal ?? openExternal)(target) === true } catch { /* manual link remains available */ }
        return send(200, { ok: true, opened })
      }
      if (method === 'GET' && routePath === '/pool') {
        try { return send(200, await deps.pool()) } catch (error) {
          const reason = POOL_REASONS.has(error?.reason) ? error.reason : 'unreachable'
          deps.logger?.warn?.(`our-free-model: pool snapshot unavailable (${reason})`)
          return send(404, { error: `pool unavailable (${reason})` })
        }
      }
      if (method === 'GET' && routePath === '/disclaimer') {
        return send(200, { ...DISCLAIMER, acknowledged: disclaimerAcknowledged(deps.settings.get()) })
      }
      if (method === 'POST' && routePath === '/disclaimer/ack') {
        deps.settings.update({ disclaimerAck: DISCLAIMER_VERSION })
        deps.settings.flush()
        return send(200, { ok: true, acknowledged: true })
      }
      if (method === 'GET' && routePath === '/announcement') {
        // A managed install also stands down the owner's onboarding copy: the
        // pack, not the plugin, speaks for what is new.
        const acknowledged = deps.managedDistribution === true || deps.settings.get().announcementAck === ANNOUNCEMENT_VERSION
        return send(200, { version: ANNOUNCEMENT_VERSION, acknowledged })
      }
      if (method === 'POST' && routePath === '/announcement/ack') {
        // Bounded like every other write to this file: the query string is
        // caller-controlled, and the comparison downstream only ever matches a
        // version id — nothing needs the whole string.
        deps.settings.update({ announcementAck: String(url.searchParams.get('version') ?? ANNOUNCEMENT_VERSION).slice(0, 64) })
        deps.settings.flush()
        return send(200, { ok: true })
      }
      if (method === 'GET' && routePath === '/announcements') {
        const view = deps.announcements.view()
        return send(200, { ...view, acked: [...ackedSet(deps)], notifyOs: deps.settings.get().notifyOs === true })
      }
      if (method === 'GET' && routePath === '/picks') {
        return send(200, await deps.picks.view())
      }
      // ── 反馈与许愿 ──────────────────────────────────────────────────────────
      // The page talks to these five routes and nothing else. Two properties are
      // load-bearing and easy to lose in a refactor:
      //
      //  · the sign-in token never appears in any response — `status` answers
      //    only `{signedIn, login}`, and the token itself stays in this process;
      //  · a failed submission is never reported as success. The proxy already
      //    refuses a missing receipt id, and a 401 from the collector is turned
      //    into a 401 here so the page can drop to "signed out" and keep the
      //    text the user typed.
      if (routePath === '/feedback' || routePath.startsWith('/feedback/')) {
        if (deps.feedback === undefined) return send(503, { error: '反馈服务不可用' })
        const action = routePath.slice('/feedback'.length)
        if (method === 'GET' && action === '') return send(200, deps.feedback.status())
        if (method === 'POST' && action === '/start') return send(200, await deps.feedback.start())
        if (method === 'POST' && action === '/poll') {
          const body = await readJson(req)
          return send(200, await deps.feedback.poll(body))
        }
        if (method === 'POST' && action === '/signout') return send(200, deps.feedback.signOut())
        if (method === 'POST' && action === '/submit') {
          const body = await readJson(req)
          if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            return send(400, { error: 'the request body must be a JSON object' })
          }
          // The version is stamped here rather than trusted from the page: a
          // report is only actionable if it names the build that produced it.
          return send(200, await deps.feedback.submit({
            ...body,
            version: deps.meta?.().version ?? '',
            platform: typeof body.platform === 'string' ? body.platform : '',
          }))
        }
        return send(404, { error: 'not found' })
      }
      if (method === 'POST' && routePath === '/announcements/ack') {
        const body = await readJson(req)
        const acked = ackedSet(deps)
        if (body.all === true) {
          // "mark all read": every release announcement currently stored.
          for (const item of deps.announcements.view().items) acked.add(item.id)
        }
        if (typeof body.id === 'string' && body.id !== '') acked.add(body.id)
        deps.announcements.ack(acked)
        return send(200, { ok: true, view: deps.announcements.view() })
      }
      if (method === 'POST' && routePath === '/announcements/refresh') {
        // Managed installs poll no feed; a manual refresh is a polite no-op
        // rather than a network round the pack never asked for.
        if (deps.managedDistribution !== true) await deps.announcements.refresh()
        return send(200, { ok: true, view: deps.announcements.view() })
      }
      if (method === 'GET' && routePath === '/update/status') {
        return send(200, deps.update.status())
      }
      if (method === 'POST' && routePath === '/update/check') {
        const result = await deps.update.check()
        return send(200, { ...result, status: deps.update.status() })
      }
      if (method === 'POST' && routePath === '/update/apply') {
        const body = await readJson(req)
        const result = await deps.update.apply(body?.version === undefined ? undefined : String(body.version))
        return send(200, { ok: true, ...result })
      }
      if (method === 'POST' && routePath === '/update/prompt') {
        const body = await readJson(req)
        return send(200, { ok: true, status: deps.update.prompt(body?.action) })
      }
      if (method === 'POST' && routePath === '/reload') {
        // A managed install does not swap its own bytes; the pack owns them.
        if (deps.managedDistribution === true) return send(409, { error: 'this installation is managed; updates are handled by the pack that installed it' })
        const status = deps.update.status()
        if (status.applying || status.recoveryRequired) return send(409, {
          error: status.applying ? 'an upgrade is already running' : 'restore the retained upgrade backup before reloading',
        })
        if (status.restartRequired === true || status.hotReloadAvailable === false) return send(409, {
          error: 'safe hot reload is unavailable in this host; restart the host to reload plugin files', restartRequired: true,
        })
        // Answer first, then swap: the response rides an already-accepted
        // socket, but the client should not wait on the reload finishing. The
        // swap closure is `deps.hotReload`, applied inside `apply` — this
        // module-level handler has no access to the fiber's own context.
        send(202, { ok: true, note: 'hot reload started' })
        setTimeout(() => {
          Promise.resolve()
            .then(() => deps.hotReload())
            .catch(error => deps.logger?.warn?.(`our-free-model: hot reload failed (${error?.message ?? error})`))
        }, 50).unref?.()
        return
      }
      if (method === 'POST' && routePath === '/settings') {
        const patch = await readJson(req)
        const visibility = validateModelVisibility(patch)
        const current = deps.settings.get()
        const next = sanitizeSettings({ ...current, ...pick(patch, ['enabled', 'exposeRegionModels', 'probeIntervalMinutes', 'autoProbeModels', 'defaultMaxTokens', 'announcementAck', 'feedUrl', 'feedPollMinutes', 'notifyOs', 'updateCheckHours', 'updateSource', 'autoReloadWatch', 'freeLane', 'developerPlugins', 'autoUpdateExtensions', 'tlsCertPath', 'tlsKeyPath']), ...visibility }, current)
        if (next.autoReloadWatch === true && deps.update.status().hotReloadAvailable === false) next.autoReloadWatch = false
        if (patch.forward !== undefined) {
          const forward = { ...(current.forward ?? {}), ...pick(patch.forward, ['enabled', 'host', 'port']) }
          // The listener spends this machine's lane, and a routable bind address
          // would let the whole subnet spend it too. Refused here so the settings
          // page says why, and again in `syncForward` for a hand-edited file.
          if (forward.enabled === true && !isLoopbackHost(forward.host ?? '127.0.0.1')) {
            return send(400, { error: 'the forward listener binds a loopback address only' })
          }
          if (forward.port !== undefined) {
            const port = Number(forward.port)
            forward.port = Number.isFinite(port) && port >= 0 && port <= 65535 ? Math.trunc(port) : (current.forward?.port ?? 0)
          }
          // The LAN relay is a second door on the same feature, so it travels in
          // the same `forward` patch — but it does *not* inherit the loopback
          // rule, because reaching another machine is its entire purpose.
          if (patch.forward.lan !== undefined) {
            const lan = { ...(current.forward?.lan ?? {}), ...pick(patch.forward.lan, ['enabled', 'port']) }
            if (lan.port !== undefined) {
              const port = Number(lan.port)
              // Zero asks the OS to choose, which is the sane default here: the
              // local port is frequently taken on a machine that already runs
              // something else.
              lan.port = Number.isFinite(port) && port >= 0 && port <= 65535 ? Math.trunc(port) : (current.forward?.lan?.port ?? 0)
            }
            forward.lan = lan
          }
          next.forward = forward
        }
        if (patch.egress !== undefined) {
          const egressPatch = pick(patch.egress, ['enabled', 'mode', 'url', 'mihomoPath', 'subscriptionIntervalSeconds'])
          if (egressPatch.subscriptionIntervalSeconds !== undefined) {
            try { normalizeSubscriptionInterval(egressPatch.subscriptionIntervalSeconds) }
            catch (error) { return send(400, { error: error.message }) }
          }
          if (egressPatch.mode !== undefined && egressPatch.mode !== 'subscription' && egressPatch.mode !== 'client') {
            return send(400, { error: 'the egress mode is "subscription" or "client"' })
          }
          for (const key of ['url', 'mihomoPath']) {
            if (egressPatch[key] !== undefined) {
              const value = String(egressPatch[key]).trim()
              if (value.length > 2048) return send(400, { error: `the egress ${key} is too long` })
              egressPatch[key] = value
            }
          }
          const egress = { ...(current.egress ?? {}), ...egressPatch }
          if (egress.enabled === true && String(egress.url ?? '') === '') {
            return send(400, { error: 'the outlet needs a subscription or proxy URL' })
          }
          next.egress = egress
        }
        deps.settings.update(next)
        deps.settings.flush()
        if (deps.settings.writeFailed) {
          deps.settings.value = current
          return send(500, { error: 'could not persist settings' })
        }
        if (next.autoReloadWatch !== current.autoReloadWatch) deps.syncWatcher?.()
        if (next.updateCheckHours !== current.updateCheckHours) deps.update?.reschedule?.()
        if (Object.keys(visibility).length > 0) deps.onVisibilityChanged?.()
        await deps.syncForward()
        await deps.syncRelay()
        await deps.syncEgress()
        return send(200, { ok: true, settings: publicSettings(deps.settings.get(), deps.forwardInfo(), deps.egressInfo()) })
      }
      if (method === 'POST' && routePath === '/refresh') {
        // A listing refresh must not turn into a probe round; only /reprobe does.
        const { sources } = await deps.refreshCatalog({ probe: false, force: true, report: true }) ?? {}
        return send(200, { ok: true, ...buildSummary(deps), sources })
      }
      if (method === 'POST' && routePath === '/reprobe') {
        // One probe, one model: the caller's pick, or the roster head. The
        // quota breaker refuses while a window is open (the response names it).
        const body = await readJson(req).catch(() => ({}))
        const outcome = await deps.refreshAvailability(true, { model: typeof body?.model === 'string' ? body.model : undefined })
        return send(200, { ok: true, probe: outcome, ...buildSummary(deps) })
      }
      if (method === 'POST' && routePath === '/lane/clear') {
        // 换出口后重试一次：出口已变（或用户自备了新出口代理），把额度断路器
        // 和每个出口的冷却一起清掉，让下一次手动检测/真实回合重新出发。
        const cleared = deps.clearLaneBreaker()
        const exits = clearLaneExits()
        return send(200, { ok: true, cleared, exits, ...buildSummary(deps) })
      }
      if (method === 'POST' && routePath === '/lane/echo') {
        // 测试出口：打第三方回显服务，不打免费网关 —— 一次测试不花配额。
        // 请求体可带 `proxy` 指定测某一条出口；不带则测车道当前会选的那条。
        const body = await readJson(req).catch(() => ({}))
        try {
          const echo = await laneProxyEcho({
            signal: req.signal ?? undefined,
            proxy: typeof body?.proxy === 'string' ? body.proxy : undefined,
          })
          return send(200, { ok: true, ...echo })
        } catch (error) {
          return send(502, { ok: false, error: String(error?.message ?? error).slice(0, 200) })
        }
      }

      // ── the extension marketplace ───────────────────────────────────────────
      if (routePath === '/extensions' || routePath.startsWith('/extensions/')) {
        if (deps.extensions === undefined) return send(503, { error: 'the extension platform is unavailable' })
        const extensions = deps.extensions
        if (method === 'GET' && routePath === '/extensions/cover') {
          // The marketplace card's banner. An <img> cannot attach headers, so
          // the image rides the same admission fence as every fetch from the
          // settings page — same origin, same cookies, same gate. Failure is
          // a 404 the card renders without; a missing banner never breaks it.
          const image = await extensions.coverImage(url.searchParams.get('id') ?? '')
          if (image === null) return send(404, { error: 'no cover for this extension' })
          res.writeHead(200, {
            'content-type': image.contentType,
            'content-length': image.bytes.length,
            // Cosmetics only: a stale banner for a few minutes is invisible.
            'cache-control': 'private, max-age=600',
            'x-content-type-options': 'nosniff',
          })
          res.end(image.bytes)
          return
        }
        if (method === 'GET' && routePath === '/extensions') {
          // A first paint waits briefly for the boot warm-up and hears why a
          // read failed; `registryError` used to be structurally empty because
          // `registryView()` never throws.
          const status = await extensions.registryStatusSoon()
          // `updates` feeds the soak countdown on the Installed tab; `audit`
          // gives the page its own 最近操作 trail; the settings bit lets the
          // toolbar's auto-update switch render the value it will write.
          // Native rows in the market install through the plugin-platform store,
          // not `/extensions/install`. The page has to know two things before it
          // can offer that action: whether a store is mounted at all (without
          // one every `/native/rpc` call is 503 NATIVE_CANDIDATE_NOT_ENABLED),
          // and which package ids the store already owns, so an installed native
          // row reads 已安装 instead of offering 安装 forever.
          const [nativeStatus, marketStats] = await Promise.all([
            nativeMarketStatus(deps.nativeCandidate), readMarketStats(await deps.marketStatsClient, status.registry),
          ])
          return send(200, {
            installed: extensions.listInstalled().filter(record => record.builtin !== true),
            native: nativeStatus,
            marketStats,
            registry: status.registry,
            registryError: status.error,
            updates: extensions.updatesAvailable(),
            registryMeta: extensions.registryMeta(),
            audit: extensions.auditTail(30),
            autoUpdate: deps.settings.get().autoUpdateExtensions === true,
          })
        }
        if (method === 'POST' && ['/extensions/market-stats/like', '/extensions/market-stats/unlike', '/extensions/market-stats/download'].includes(routePath)) {
          const { id, idempotencyKey } = await readJson(req) ?? {}
          if (typeof id !== 'string' || !extensions.registryView()?.plugins?.some(row => row.id === id)) {
            return send(400, { error: 'MARKET_STATS_INVALID_ITEM' })
          }
          if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(idempotencyKey)) {
            return send(400, { error: 'MARKET_STATS_EVENT_REQUIRED' })
          }
          const client = await deps.marketStatsClient
          const operation = routePath.split('/').at(-1)
          try {
            const result = operation === 'download'
              ? await client?.signal(id, 'download', idempotencyKey)
              : await client?.[operation](id, idempotencyKey)
            return send(200, result ?? { itemId: id, known: false, reason: 'endpoint-unconfigured', likeCount: null, liked: null, downloads: null })
          } catch {
            return send(503, { error: 'MARKET_STATS_UNAVAILABLE' })
          }
        }
        if (method === 'POST' && routePath === '/extensions/registry/refresh') {
          try {
            await extensions.refreshRegistry({ force: true })
            const status = await extensions.registryStatusSoon()
            return send(200, { ok: true, installed: extensions.listInstalled().filter(record => record.builtin !== true),
              registry: status.registry, registryError: status.error })
          } catch (error) {
            return send(502, { error: String(error?.message ?? error), installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/install') {
          const body = await readJson(req)
          try {
            const id = String(body?.id ?? '')
            // A native row cannot go through `extensions.install`: that path is
            // the legacy VM installer, whose static scan admits only `ofm:sdk`
            // imports and rejects a native package's relative ones. Route it to
            // the installation store instead, which plans against the digest the
            // signed index published and verifies the bytes before mounting.
            const nativeRow = nativeMarketRow(extensions, id)
            const options = { version: typeof body?.version === 'string' ? body.version : undefined }
            const record = nativeRow !== undefined
              ? await installNativeMarketRow(deps.nativeCandidate, nativeRow, options)
              : await extensions.install(id, options)
            if (deps.marketStatsClient) {
              // A committed install gets one download event, outside the install transaction.
              void Promise.resolve(deps.marketStatsClient).then(client => {
                if (extensions.registryView()?.plugins?.some(row => row.id === id)) {
                  return client?.signal(id, 'download', `install-${randomUUID()}`)
                }
              }).catch(() => {})
            }
            return send(200, { ok: true, record, nativeInstall: nativeRow !== undefined, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'GET' && routePath === '/extensions/history') {
          try {
            const id = url.searchParams.get('id') ?? ''
            return send(200, { id, versions: extensions.installedHistory(id) })
          } catch (error) { return send(400, { error: String(error?.message ?? error) }) }
        }
        if (method === 'POST' && routePath === '/extensions/pin') {
          const body = await readJson(req)
          try {
            const record = extensions.setPinnedVersion(String(body?.id ?? ''), body?.version === null ? null : String(body?.version ?? ''))
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true), registry: extensions.registryView() })
          } catch (error) { return send(400, { error: String(error?.message ?? error) }) }
        }
        if (method === 'POST' && routePath === '/extensions/rollback') {
          const body = await readJson(req)
          try {
            const record = await extensions.rollback(String(body?.id ?? ''), String(body?.version ?? ''))
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) { return send(400, { error: String(error?.message ?? error) }) }
        }
        if (method === 'POST' && routePath === '/extensions/uninstall') {
          const body = await readJson(req)
          try {
            const id = String(body?.id ?? '')
            if (await isNativeMarketInstallation(extensions, deps.nativeCandidate, id)) {
              const result = await uninstallNativeMarketRow(deps.nativeCandidate, id)
              return send(200, { ok: true, nativeUninstall: true, ...result, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
            }
            await extensions.uninstall(id)
            return send(200, { ok: true, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/toggle') {
          const body = await readJson(req)
          try {
            const id = String(body?.id ?? ''), enabled = body?.enabled === true
            if (await isNativeMarketInstallation(extensions, deps.nativeCandidate, id)) {
              const result = await setNativeMarketEnabled(deps.nativeCandidate, id, enabled)
              return send(200, { ok: true, nativeToggle: true, record: { ...result, state: result.enabled ? 'running' : 'stopped' }, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
            }
            const record = await extensions.setEnabled(id, enabled)
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/config') {
          const body = await readJson(req)
          try {
            const record = await extensions.saveConfig(String(body?.id ?? ''), body?.values ?? {})
            // `installed` travels with every mutation: the page renders its cards
            // from it, so a config write has to hand the new values back or the
            // control snaps to the state it was rendered with.
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/secret') {
          const body = await readJson(req)
          try {
            const record = await extensions.saveSecret(String(body?.id ?? ''), String(body?.key ?? ''), body?.value)
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/self-test') {
          // The manifest's optional selfTest(ctx) on demand; the verdict rides
          // back as data (a failed hook is a result, not an HTTP error), so the
          // card renders ✗ + reason instead of the page falling into the toast.
          const body = await readJson(req)
          try {
            return send(200, await extensions.runSelfTest(String(body?.id ?? '')))
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
      }
      if (method === 'GET' && routePath === '/forward/key') {
        return send(200, { key: deps.settings.get().forwardKey ?? '' })
      }
      if (method === 'GET' && routePath === '/gateway/keys') {
        try {
          const usage = deps.stats?.get?.().gatewayKeys ?? {}
          return send(200, { keys: listGatewayKeys(deps.settings.get().gatewayKeys ?? []).map(key => ({
            ...key, ...(usage[key.id] && typeof usage[key.id] === 'object' ? { usage: usage[key.id] } : {}),
          })) })
        }
        catch { return send(500, { error: 'Stored gateway keys are invalid', code: 'INVALID_GATEWAY_KEY_STORE' }) }
      }
      if (method === 'GET' && routePath === '/channels/preferences') {
        return send(200, { preferences: normalizeChannelPreferences(deps.settings.get().channelPreferences) })
      }
      if (method === 'POST' && routePath === '/channels/preferences') {
        const body = await readJson(req)
        const preferences = normalizeChannelPreferences(body)
        deps.settings.update({ channelPreferences: preferences })
        deps.settings.flush()
        if (deps.settings.writeFailed) return send(500, { error: 'could not persist channel preferences' })
        return send(200, { preferences })
      }
      if (method === 'POST' && routePath === '/gateway/keys') {
        const body = await readJson(req)
        const previous = deps.settings.get().gatewayKeys ?? []
        try {
          const created = createGatewayKey(previous, body)
          deps.settings.update({ gatewayKeys: created.records })
          deps.settings.flush()
          if (deps.settings.writeFailed) {
            deps.settings.update({ gatewayKeys: previous })
            return send(500, { error: 'could not persist the gateway key', code: 'GATEWAY_KEY_PERSIST_FAILED' })
          }
          return send(200, { key: created.key, metadata: created.metadata, keys: listGatewayKeys(created.records) })
        } catch (error) {
          return send(400, { error: String(error?.message ?? error), code: error?.code ?? 'INVALID_GATEWAY_KEY' })
        }
      }
      if (method === 'POST' && routePath === '/gateway/keys/revoke') {
        const body = await readJson(req)
        const previous = deps.settings.get().gatewayKeys ?? []
        try {
          const records = revokeGatewayKey(previous, body?.id)
          deps.settings.update({ gatewayKeys: records })
          deps.settings.flush()
          if (deps.settings.writeFailed) {
            deps.settings.update({ gatewayKeys: previous })
            return send(500, { error: 'could not persist the gateway key revocation', code: 'GATEWAY_KEY_PERSIST_FAILED' })
          }
          return send(200, { keys: listGatewayKeys(records) })
        } catch (error) {
          return send(error?.code === 'NOT_FOUND' ? 404 : 400, { error: String(error?.message ?? error), code: error?.code ?? 'INVALID_GATEWAY_KEY' })
        }
      }
      if (method === 'POST' && routePath === '/forward/rotate') {
        return send(200, { key: deps.rotateKey() })
      }
      // The channels' gateway relay (the pack's loopback OpenAI endpoint,
   // re-exposed under this plugin's own key). Status never carries a secret;
      // the key routes are read by the same fence as every other route here.
      if (method === 'GET' && routePath === '/chan-gateway') {
        return send(200, deps.chanRelay.status())
      }
      if (method === 'POST' && routePath === '/chan-gateway/apply') {
        const body = await readJson(req)
        return send(200, await deps.chanRelay.apply(body))
      }
      if (method === 'GET' && routePath === '/chan-gateway/key') {
        return send(200, { key: deps.chanRelay.key() })
      }
      if (method === 'POST' && routePath === '/chan-gateway/rotate') {
        return send(200, { key: deps.chanRelay.rotate() })
      }
      if (method === 'GET' && routePath === '/forward/lan/key') {
        return send(200, { key: deps.settings.get().forwardLanKey ?? '' })
      }
      if (method === 'POST' && routePath === '/forward/lan/rotate') {
        return send(200, { key: deps.rotateLanKey() })
      }
      // The relay binds every interface, so which address a peer should dial is a
      // property of this machine right now — not of the moment the relay started.
      // The panel polls this while the relay is on: a laptop that switched
      // networks (or brought a VPN up) holds different addresses, and the one it
      // was showing is the one the user copies to the other machine.
      if (method === 'GET' && routePath === '/forward/lan/addresses') {
        return send(200, { addresses: deps.lanAddresses() })
      }
      // The subscription/proxy URL is a credential, so it lives outside every
      // routine payload and leaves the process only when the settings page asks
      // for it — the same shape as the forward keys above.
      if (method === 'GET' && routePath === '/egress/url') {
        return send(200, { url: deps.settings.get().egress?.url ?? '' })
      }
      if (method === 'POST' && routePath === '/bench') {
        const body = await readJson(req)
        if (pausedSelection(body?.model, deps.settings.get().combos)) throw eacUnavailable()
        const controller = new AbortController()
        const abort = () => controller.abort(new UpstreamError('Text test cancelled', CODE.aborted))
        res.once?.('close', abort)
        try {
          if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'invalid body' })
          const result = await deps.testModel(String(body.model ?? ''), body.effort === undefined ? undefined : String(body.effort), { signal: controller.signal })
          if (!controller.signal.aborted) return send(200, result)
          return
        } catch (error) {
          if (!controller.signal.aborted) throw httpError(error.status === 404 ? 404 : error.code === CODE.timeout ? 504 : 502, String(error.message ?? error))
          return
        } finally { res.removeListener?.('close', abort) }
      }
      return send(404, { error: 'not found' })
    } catch (error) {
      if (routePath === '/engine/optional' || routePath.startsWith('/engine/optional/') || deps.optionalWorkbench && (
        routePath === '/engine/start' || routePath === '/engine/refresh' || routePath.startsWith('/engine/ui')
      )) {
        const failure = workbenchHttpFailure(error)
        return send(failure.status, { error: failure.error })
      }
      if (error?.code === EAC_PAUSED.code) return send(503, { error: EAC_PAUSED.message, code: EAC_PAUSED.code })
      const status = Number(error?.statusCode)
      const responseStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
      if (routePath === '/subscriptions' || routePath.startsWith('/subscriptions/')) {
        // Parse errors can quote an import body; never echo credential input.
        return send(responseStatus, { error: ({
          400: 'Invalid subscription request', 404: 'Subscription account not found',
          413: 'request body too large', 499: 'Subscription request aborted',
        })[responseStatus] ?? 'Subscription operation failed' })
      }
      return send(responseStatus, { error: String(error?.message ?? error), ...(error?.code === 'ROUTING_PERSIST_FAILED' ? { code: error.code } : {}) })
    }
  }
}

function ackedSet(deps) {
  const value = deps.settings.get().announcementsAcked
  return new Set(Array.isArray(value) ? value : [])
}

export function pick(source, keys) {
  const out = {}
  for (const key of keys) if (source?.[key] !== undefined) out[key] = source[key]
  return out
}

/** The most a browser-API request body may weigh. The settings patch and the
 *  announcement acks are the largest real payloads here by orders of magnitude;
 *  without a cap, any caller past the fence could buffer unbounded bytes into
 *  the host process — a different standard than the forward listener's 8 MB. */
const MAX_API_BODY_BYTES = 1024 * 1024

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_API_BODY_BYTES) throw httpError(413, 'request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try { return JSON.parse(text) } catch (error) {
    // A body that was sent but is not JSON is a client bug, not "no body":
    // answering {} made POST /settings a silent 200 no-op. Empty bodies stay
    // legal ({} above) because no-body POSTs are real routes here.
    throw httpError(400, `invalid JSON body (${error?.message ?? error})`)
  }
}


/**
 * The token-saver section as the browser may see it.
 *
 * Normalized rather than echoed: a stored level id that is not in the family's
 * list would otherwise reach a `<select>` with no matching option and render as
 * "off" while the pipeline was still using something else.
 */
export function publicTokenSaver(section) {
  const config = saverConfig({ tokenSaver: section })
  return {
    enabled: config.enabled,
    rtk: config.rtk,
    prompts: { caveman: config.caveman, ponytail: config.ponytail },
    cavemanLevels: CAVEMAN_LEVELS,
    ponytailLevels: PONYTAIL_LEVELS,
    // The URL is not a credential in the key sense, but it is user input that
    // can carry one in its path — so it is echoed as configured, and the probe
    // route is what reports whether anything answers it.
    headroom: config.headroom,
  }
}

/**
 * The aggregate section with every key replaced by a fingerprint.
 *
 * A provider key is a bearer credential for somebody else's account — the one
 * thing in this document that must never be echoed. It stays in the 0600
 * settings file; `hasKey` plus the last four characters are all the panel needs
 * to tell "configured" from "not configured" and to let a user recognise which
 * key is stored. The value itself is served only to the page that set it, and
 * only as a mask.
 */
export function publicAggregate(section) {
  const providers = section?.providers ?? {}
  const out = {}
  for (const [id, value] of Object.entries(providers)) {
    if (id.trim() === 'ofm_local' || !isUserProvider({ id: id.trim() }) || value === null || typeof value !== 'object') continue
    const key = typeof value.apiKey === 'string' ? value.apiKey : ''
    const keys = publicKeyList(value.keys)
    out[id] = {
      enabled: value.enabled !== false,
      hasKey: key !== '' || keys.some(entry => entry.enabled && entry.hasKey),
      keyHint: key === '' ? (keys.find(entry => entry.hasKey)?.keyHint ?? '') : `…${key.slice(-4)}`,
      keys,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
      hasProxy: typeof value.proxy === 'string' && value.proxy !== '',
      proxyHint: maskProxyUrl(value.proxy),
      models: Array.isArray(value.models) ? value.models : [],
      discovered: Array.isArray(value.discovered) ? value.discovered : [],
      addedAt: Number.isFinite(value.addedAt) ? value.addedAt : 0,
      lastTest: value.lastTest ?? null,
    }
  }
  return { enabled: section?.enabled !== false, providers: out }
}

export function manualProviderId(value) {
  const id = String(value ?? '').trim()
  if (id === 'ofm_local') throw httpError(403, 'OFM Local is managed by Local Studio')
  return id
}

/** The provider registry, compact enough for one settings page to hold. */
export function publicProviderRegistry(section) {
  const custom = customProvidersOf(section).filter(isUserProvider)
  return [
    ...listProviders().filter(provider => provider.id !== 'ofm_local' && isUserProvider(provider)).map(provider => ({
      id: provider.id,
      name: provider.name,
      category: provider.category,
      authKind: provider.auth?.kind ?? 'apiKey',
      credentialUrl: provider.auth?.url ?? '',
      baseUrl: provider.baseUrl ?? '',
      baseUrlOverrideEnv: provider.baseUrlOverrideEnv ?? '',
      format: provider.format,
      website: provider.website ?? '',
      notes: provider.notes ?? '',
      local: provider.local === true,
      modelCount: Array.isArray(provider.models) ? provider.models.length : 0,
      models: (Array.isArray(provider.models) ? provider.models : []).map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: model.contextWindow ?? null,
        vision: model.vision === true,
        reasoning: model.reasoning === true,
      })),
    })),
    ...custom.map(provider => ({
      id: provider.id,
      name: provider.name,
      category: 'custom',
      authKind: provider.auth?.kind ?? 'apiKey',
      credentialUrl: '',
      baseUrl: provider.baseUrl ?? '',
      baseUrlOverrideEnv: '',
      format: provider.format,
      website: provider.website ?? '',
      notes: provider.notes ?? '',
      local: false,
      custom: true,
      modelCount: Array.isArray(provider.models) ? provider.models.length : 0,
      models: (Array.isArray(provider.models) ? provider.models : []).map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: null,
        vision: false,
        reasoning: false,
      })),
    })),
  ]
}

/** The five local answers, in evaluation order. */
export const OPTIMIZATION_KINDS = OPTIMIZATIONS

/**
 * The local-optimization switches as the browser may see them.
 *
 * Each kind is reported individually even when the section is off, because the
 * page shows five separate switches: a master switch that silently blanked them
 * would look like the per-kind values had been lost.
 */
export function publicLocalOptimize(section) {
  const config = section ?? {}
  const out = { enabled: config.enabled !== false }
  for (const kind of OPTIMIZATION_KINDS) out[kind] = config[kind] !== false
  return out
}

/** The switches in the shape `tryOptimizations` wants. */
export function optimizeConfig(section) {
  const publicView = publicLocalOptimize(section)
  return publicView.enabled === true ? publicView : null
}

/**
 * Connection recipes for the local gateway.
 *
 * Generated rather than stored: the port can move when the requested one is
 * taken, so a snippet baked into the page at mount time is a snippet that lies
 * after a restart. Everything here is derived from what the listeners actually
 * bound and the keys they actually demand.
 */
export function clientSnippets({ forward, key, lanKey, models }) {
  const running = forward.running === true
  const scheme = forward.secure === true ? 'https' : 'http'
  const base = running ? `${scheme}://127.0.0.1:${forward.port}` : `${scheme}://127.0.0.1:<forward-port>`
  const lanAddress = forward.lan.running === true && forward.lan.addresses.length > 0
    ? `${forward.lan.secure === true ? 'https' : 'http'}://${forward.lan.addresses[0]}:${forward.lan.port}`
    : ''
  const shownKey = key === '' ? '<forward-key>' : key
  const shownLanKey = lanKey === '' ? '<lan-key>' : lanKey
  const sample = models[0] ?? 'deepseek-v4-flash-free'
  const snippets = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      language: 'bash',
      body: [
        `export ANTHROPIC_BASE_URL=${base}`,
        `export ANTHROPIC_AUTH_TOKEN=${shownKey}`,
        `export ANTHROPIC_MODEL=${sample}`,
        '# the gateway speaks /v1/messages natively — no translation shim needed',
      ].join('\n'),
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      language: 'toml',
      body: [
        '# ~/.codex/config.toml',
        'model_provider = "ofm"',
        `model = "${sample}"`,
        '',
        '[model_providers.ofm]',
        'name = "Our Free Model"',
        `base_url = "${base}/v1"`,
        'wire_api = "responses"',
        `env_key = "OFM_API_KEY"`,
      ].join('\n'),
    },
    {
      id: 'openai-sdk',
      name: 'OpenAI SDK / any OpenAI-compatible tool',
      language: 'python',
      body: [
        'from openai import OpenAI',
        `client = OpenAI(base_url="${base}/v1", api_key="${shownKey}")`,
        `client.chat.completions.create(model="${sample}", messages=[{"role": "user", "content": "hi"}])`,
      ].join('\n'),
    },
    {
      id: 'anthropic-sdk',
      name: 'Anthropic SDK',
      language: 'python',
      body: [
        'from anthropic import Anthropic',
        `client = Anthropic(base_url="${base}", api_key="${shownKey}")`,
        `client.messages.create(model="${sample}", max_tokens=1024, messages=[{"role": "user", "content": "hi"}])`,
      ].join('\n'),
    },
    {
      id: 'curl',
      name: 'curl',
      language: 'bash',
      body: [
        `curl ${base}/v1/chat/completions \\`,
        `  -H "authorization: Bearer ${shownKey}" \\`,
        '  -H "content-type: application/json" \\',
        `  -d '{"model":"${sample}","messages":[{"role":"user","content":"hi"}]}'`,
        '',
        '# the Anthropic surface answers on the same port:',
        `curl ${base}/v1/messages \\`,
        `  -H "x-api-key: ${shownKey}" \\`,
        '  -H "anthropic-version: 2023-06-01" \\',
        '  -H "content-type: application/json" \\',
        `  -d '{"model":"${sample}","max_tokens":1024,"messages":[{"role":"user","content":"hi"}]}'`,
      ].join('\n'),
    },
  ]
  if (lanAddress !== '') {
    snippets.push({
      id: 'lan',
      name: 'Another device on your network',
      language: 'bash',
      body: [
        `# the LAN relay is up on this machine; its key is not the local one`,
        `export OPENAI_BASE_URL=${lanAddress}/v1`,
        `export OPENAI_API_KEY=${shownLanKey}`,
      ].join('\n'),
    })
  }
  return {
    running,
    baseUrl: base,
    lanUrl: lanAddress,
    key: shownKey,
    models,
    snippets,
  }
}

export function publicCombo(entry) {
  return {
    id: entry.id, name: entry.name, models: entry.combo,
    contextWindow: entry.contextWindow, maxOutput: entry.maxOutput, vision: entry.vision === true,
    stays: entry.stays ?? 'off', listed: entry.listed !== false,
    ...(entry.compact ? { compact: entry.compact } : {}),
    available: entry.available !== false, missingModels: entry.missingModels ?? [],
  }
}

export function publicSettings(settings, forwardInfo, egressInfo) {
  return {
    ...publicModelVisibility(settings),
    enabled: settings.enabled !== false,
    exposeRegionModels: settings.exposeRegionModels !== false,
    probeIntervalMinutes: settings.probeIntervalMinutes ?? 15,
    autoProbeModels: settings.autoProbeModels === true,
    defaultMaxTokens: settings.defaultMaxTokens ?? 32768,
    tlsCertPath: typeof settings.tlsCertPath === 'string' ? settings.tlsCertPath : '',
    tlsKeyPath: typeof settings.tlsKeyPath === 'string' ? settings.tlsKeyPath : '',
    announcementAck: settings.announcementAck ?? '',
    feedUrl: typeof settings.feedUrl === 'string' ? settings.feedUrl : '',
    feedPollMinutes: settings.feedPollMinutes ?? 30,
    notifyOs: settings.notifyOs === true,
    updateCheckHours: settings.updateCheckHours ?? 6,
    updateSource: normalizeUpdateSource(settings.updateSource),
    autoReloadWatch: settings.autoReloadWatch === true,
    reloadedAt: settings.reloadedAt ?? 0,
    reloadCount: settings.reloadCount ?? 0,
    tokenSaver: publicTokenSaver(settings.tokenSaver),
    aggregate: publicAggregate(settings.aggregate),
    combos: normalizeCombos(settings.combos).map(combo => ({
      id: combo.id,
      name: combo.name,
      models: combo.models,
      strategy: combo.strategy,
      stickyLimit: combo.stickyLimit,
      ...(combo.weights && Object.keys(combo.weights).length ? { weights: combo.weights } : {}),
      ...(combo.stays ? { stays: combo.stays } : {}),
      ...(combo.listed === false ? { listed: false } : {}),
      ...(combo.context ? { context: combo.context } : {}),
      ...(combo.compact ? { compact: combo.compact } : {}),
      enabled: combo.enabled,
    })),
    forward: {
      ...(settings.forward ?? {}),
      running: forwardInfo.running,
      secure: forwardInfo.secure === true,
      actualPort: forwardInfo.port,
      error: forwardInfo.error,
      notice: forwardInfo.notice ?? '',
      lan: {
        ...(settings.forward?.lan ?? {}),
        running: forwardInfo.lan?.running === true,
        secure: forwardInfo.lan?.secure === true,
        actualPort: forwardInfo.lan?.port ?? 0,
        host: forwardInfo.lan?.host ?? '',
        error: forwardInfo.lan?.error ?? '',
        addresses: forwardInfo.lan?.addresses ?? [],
      },
    },
    // A subscription link is not an endpoint, it is a bearer credential: the
    // path of the URL *is* the token, which is why it is handled like the
    // forward keys and not like `feedUrl`. Stored as given, but never echoed —
    // `urlLabel` is the masked host for the panel, `hasUrl` says whether one is
    // set at all, and the value itself is served only by `GET /egress/url`, on
    // the settings page's own ask (see src/egress.js `outletLabel`).
    egress: {
      ...pick(settings.egress ?? {}, ['enabled', 'mode', 'mihomoPath']),
      subscriptionIntervalSeconds: settings.egress?.subscriptionIntervalSeconds ?? 86400,
      hasUrl: String(settings.egress?.url ?? '') !== '',
      urlLabel: outletLabel(settings.egress?.url ?? ''),
      outlet: egressInfo?.outlet ?? '',
      running: egressInfo?.running === true,
      active: egressInfo?.active === true,
      // The node url-test is carrying traffic on, its last measured delay, and
      // how long reaching the gateway took. All three are readings, not state.
      node: egressInfo?.node ?? '',
      nodeDelayMs: egressInfo?.nodeDelayMs ?? 0,
      latencyMs: egressInfo?.latencyMs ?? 0,
      latencyAt: egressInfo?.latencyAt ?? 0,
      error: egressInfo?.error ?? '',
    },
  }
}

export function buildSummary(deps) {
  const state = deps.state()
  const snapshot = deps.availability.get()
  const forwardInfo = deps.forwardInfo()
  const update = deps.update.status()
  const feedView = deps.announcements.view()
  const defaultMaxTokens = deps.settings.get().defaultMaxTokens
  // Read per summary, not captured at boot: a process that outlived the Bun
  // installation must stop claiming the transport is unavailable. A plain
  // boolean is still accepted for compositions and tests that predate the
  // function form.
  const bunReady = typeof deps.bunAvailable === 'function' ? deps.bunAvailable() : deps.bunAvailable !== false
  // Lanes that carry no availability verdict of their own. The absorbed channels
  // and the aggregate lane are named by a listing round that already succeeded,
  // and a combo is a view over rows that were themselves named — none of them is
  // pinged. A listing is not an inference verdict; explicit tests add their own samples.
  const unprobed = entry => isEacEntry(entry) || isKiloEntry(entry) || isAggregateEntry(entry) || isComboEntry(entry) || isSubscriptionEntry(entry)
  const eacAuth = deps.eacAuth?.cached?.() ?? null
  const listedHidden = listedComboMembers(state.settings?.combos ?? [])
  return {
    engine: {
      available: deps.magpieEngine?.status?.().available === true,
      retired: deps.magpieEngine?.status?.().retired === true,
      optional: deps.optionalWorkbench !== undefined,
    },
    eacPreview: freshEacAuthorization(eacAuth) ? eacModelPreview() : [],
    catalog: visibleModelRows(state.catalog, eacAuth)
      .filter(entry => entry.channel === 'combo' || !listedHidden.has(entry.id))
      .map(entry => ({
      ...entry,
      hiddenByUser: hiddenIdsFor(entry, state.visibility).length > 0,
      hiddenIds: hiddenIdsFor(entry, state.visibility),
      visibleIds: visibleIdsFor(entry, state.visibility),
      hiddenByGroup: isModelHiddenByGroup(entry, state.settings),
      hiddenByLane: isModelHiddenByLane(entry, state.visibility),
      hiddenByAllowlist: isModelHiddenByAllowlist(entry, state.visibility),
      visibilityLane: visibilityLaneOf(entry),
      ...modelAvailability(entry.id, snapshot, unprobed(entry), { bunAvailable: bunReady }),
      // What each rung of the effort menu will really put on the wire for this
      // model, so the page never shows a 32K "output ceiling" beside a call that
      // was cut off at 8K. A model with no effort menu has no ladder to show;
      // a menu model's rungs are flat (its level, not the ladder, is the wire
      // control), which is what the card's "default ceiling" tag then reads.
      ...(entry.reasoning === true ? { budgets: budgetLadder(entry, undefined, defaultMaxTokens) } : {}),
      // `null` here is what the picker does not advertise; the roster still lists
      // those models, because "the probe refused it" is the user's only evidence.
      route: (state.membership[ROUTE_MAIN] ?? []).includes(entry.id) ? ROUTE_MAIN
        : (state.membership[ROUTE_REGION] ?? []).includes(entry.id) ? ROUTE_REGION : null,
    })),
    settings: publicSettings(deps.settings.get(), forwardInfo, deps.egressInfo()),
    egress: forwardInfo.egress ?? snapshot.egress ?? null,
    outlet: deps.egressInfo(),
    // The free lane's quota breaker and its exit: what the page's lane card
    // renders as the countdown / lock banner, and the proxy seam issue #708's
    // bypass reduces to. `lane` is null until a real verdict exists.
    lane: snapshot.lane ?? null,
    // The breaker's own verdict, evaluated now: `{ok: true}` unless a recorded
    // window is still open. The raw `lane` row above says what was recorded
    // (and when); this says whether it still binds, so the page can decide
    // whether to offer the release button without re-deriving the rules. It is
    // also where the 30-minute read-side clamp shows up: an oversized window
    // written by an older build reports as open only until `retryAt` here.
    laneGate: deps.laneGate?.() ?? { ok: true },
    freeLane: {
      proxyActive: freeLaneProxyActive(),
      proxyConfigured: (Array.isArray(deps.settings.get().freeLane?.proxies) && deps.settings.get().freeLane.proxies.length > 0)
        || String(deps.settings.get().freeLane?.proxyUrl ?? '').trim() !== '',
      // The configured exits with their live cooldown, so the page can show
      // which route is spent and for how long. Labels are masked (protocol, host,
      // port only) — an exit URL routinely carries credentials in its userinfo.
      exits: freeLaneExitSnapshot(),
      maxTries: Number(deps.settings.get().freeLane?.maxTries) || 3,
      transport: process.env.OUR_FREE_MODEL_FREE_TRANSPORT ?? 'auto',
    },
    // Environment readiness for the free lane: the official POST inference
    // needs a local Bun, and a user who never learns that reads only a failed
    // turn. Re-probed on each summary read (see `bunReady` above), so the pill
    // disappears as soon as the executable is installed.
    bun: bunReady,
    catalogSyncedAt: deps.settings.get().catalogSyncedAt ?? 0,
    probedAt: snapshot.at ?? 0,
    announcementVersion: ANNOUNCEMENT_VERSION,
    disclaimerVersion: DISCLAIMER_VERSION,
    version: deps.meta().version,
    distribution: deps.meta().distribution,
    announcements: { unread: feedView.unread, fetchedAt: feedView.fetchedAt },
    // One bit for the settings page: false with an empty EAC group means the
    // gate never opened (a host the kernel gave no profile context), which is a
    // different sentence from "the relay is down" (issue #60).
    laneAvailable: deps.laneAvailable?.() === true,
    // The last GitHub-authorization verdict (the settings page refreshes it via
    // /eac/status on mount). `authorized: false` with the lane available is the
    // one state the model cards badge as locked.
    eacAuth,
    // Whether the absorbed free-channel pack is live on this host, and its
    // failure reason when it is not (see the mount in `apply`).
    channels: deps.channels?.() ?? { state: 'unknown', error: '' },
    nativeChannels: deps.nativeChannels?.() ?? [],
    extensions: deps.extensions !== undefined ? { installed: deps.extensions.listInstalled().filter(record => record.builtin !== true) } : null,
    update: { available: update.available, latest: update.latest, current: update.current, checkedAt: update.checkedAt, applying: update.applying, managed: update.managed === true },
  }
}

