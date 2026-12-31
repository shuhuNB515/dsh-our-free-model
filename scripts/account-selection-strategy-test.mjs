/**
 * Contract tests for Issue #228 Phase 1: explicit opt-in per-provider account
 * selection strategies (`priority`, `round-robin`, `quota-aware`), index
 * persistence, and backup round-trip compatibility.
 *
 * Run: node --test scripts/account-selection-strategy-test.mjs
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AccountIndexStore,
  DEFAULT_SELECTION_STRATEGY,
  SELECTION_STRATEGIES,
  normalizeSelectionStrategies,
  normalizeSelectionStrategy,
} from '../src/accounts/core/index-store.js'
import {
  createRoundRobinCursor,
  orderCandidates,
  selectCandidates,
} from '../src/accounts/core/selection.js'
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BackupFormatError,
  assertBackupPayload,
  exportBackup,
  importBackup,
  strategiesFromPayload,
} from '../src/accounts/core/backup.js'

const rows = [
  { id: 'a', provider: 'trae', enabled: true },
  { id: 'b', provider: 'trae', enabled: true, modelRateLimits: { 'glm-5': 5_000 } },
  { id: 'c', provider: 'trae', enabled: false },
  { id: 'd', provider: 'trae', enabled: true },
  { id: 'e', provider: 'loomy', enabled: true },
]

function memoryStore(initial) {
  let doc = initial
  let writes = 0
  const store = new AccountIndexStore({
    load: () => doc,
    save: async state => {
      writes += 1
      doc = JSON.parse(JSON.stringify(state))
    },
  })
  return { store, read: () => doc, writes: () => writes }
}

test('strategy normalization defaults to priority and stores only explicit opt-ins', () => {
  assert.deepEqual([...SELECTION_STRATEGIES], ['priority', 'round-robin', 'quota-aware'])
  assert.equal(DEFAULT_SELECTION_STRATEGY, 'priority')
  assert.equal(normalizeSelectionStrategy(' ROUND-ROBIN '), 'round-robin')
  assert.equal(normalizeSelectionStrategy('Quota-Aware'), 'quota-aware')
  assert.equal(normalizeSelectionStrategy('unknown'), 'priority')
  assert.equal(normalizeSelectionStrategy(null), 'priority')
  assert.deepEqual(
    normalizeSelectionStrategies({
      trae: 'round-robin',
      loomy: 'priority',
      qoder: 'QUOTA-AWARE',
      bad: 'random',
      '': 'round-robin',
    }),
    { trae: 'round-robin', qoder: 'quota-aware' },
  )
})

test('priority strategy preserves manual drag order and never mutates input', () => {
  const before = structuredClone(rows)
  assert.deepEqual(
    selectCandidates(rows, 'trae', 'kimi-k3', 1_000, undefined, { strategy: 'priority' }).map(r => r.id),
    ['a', 'b', 'd'],
  )
  assert.deepEqual(
    selectCandidates(rows, 'trae', 'kimi-k3', 1_000, undefined, { strategy: 'bogus' }).map(r => r.id),
    ['a', 'b', 'd'],
  )
  assert.deepEqual(rows, before)
})

test('round-robin rotates cleanly across non-cooling accounts and advances past cooling predecessors', () => {
  const cursor = createRoundRobinCursor(4)
  const picks = []
  for (let i = 0; i < 6; i += 1) {
    const ordered = selectCandidates(rows, 'trae', 'kimi-k3', 1_000, undefined, {
      strategy: 'round-robin',
      cursor,
      advanceCursor: true,
    })
    picks.push(ordered[0].id)
  }
  assert.deepEqual(picks, ['a', 'b', 'd', 'a', 'b', 'd'])

  // If the last picked account (`b`) enters cooldown for `glm-5`, rotation must
  // advance to `d` rather than restarting at `a` and starving tail accounts.
  cursor.remember('trae', 'glm-5', 'b')
  assert.deepEqual(
    selectCandidates(rows, 'trae', 'glm-5', 1_000, undefined, { strategy: 'round-robin', cursor }).map(r => r.id),
    ['d', 'a'],
  )

  // Deleted/unknown cursor id falls back safely to manual order.
  cursor.remember('trae', 'kimi-k3', 'deleted-account')
  assert.deepEqual(
    selectCandidates(rows, 'trae', 'kimi-k3', 1_000, undefined, { strategy: 'round-robin', cursor }).map(r => r.id),
    ['a', 'b', 'd'],
  )
})

test('round-robin cursor stays bounded and supports per-provider clearing', () => {
  const cursor = createRoundRobinCursor(2)
  cursor.remember('trae', 'm1', 'a')
  cursor.remember('trae', 'm2', 'b')
  cursor.remember('loomy', 'm1', 'e')
  assert.equal(cursor.size, 2)
  assert.equal(cursor.get('trae', 'm1'), undefined)
  assert.equal(cursor.get('trae', 'm2'), 'b')
  cursor.clear('trae')
  assert.equal(cursor.get('trae', 'm2'), undefined)
  assert.equal(cursor.get('loomy', 'm1'), 'e')
})

test('quota-aware ranks positive quota descending, keeps unknowns fail-open, and puts zero last', () => {
  const candidates = [
    { id: 'zero', provider: 'trae', enabled: true },
    { id: 'unknown-1', provider: 'trae', enabled: true },
    { id: 'low', provider: 'trae', enabled: true },
    { id: 'high-a', provider: 'trae', enabled: true },
    { id: 'high-b', provider: 'trae', enabled: true },
    { id: 'unknown-2', provider: 'trae', enabled: true },
  ]
  const quotas = new Map([
    ['zero', 0],
    ['unknown-1', Number.NaN],
    ['low', 10],
    ['high-a', 80],
    ['high-b', 80],
    ['unknown-2', -5],
  ])
  assert.deepEqual(
    orderCandidates(candidates, 'quota-aware', { quotas }).map(r => r.id),
    ['high-a', 'high-b', 'low', 'unknown-1', 'unknown-2', 'zero'],
  )
  // Without any channel quota reader, quota-aware fails open to manual drag order.
  assert.deepEqual(
    orderCandidates(candidates, 'quota-aware', {}).map(r => r.id),
    candidates.map(r => r.id),
  )
  // Throwing quota reader also fails open without aborting selection.
  assert.deepEqual(
    orderCandidates(candidates, 'quota-aware', {
      getQuota: () => { throw new Error('balance unavailable') },
    }).map(r => r.id),
    candidates.map(r => r.id),
  )
})

test('AccountIndexStore persists sparse selectionStrategies and skips redundant writes', async () => {
  const { store, read, writes } = memoryStore({ accounts: [], disabledModels: {} })
  assert.equal(store.getSelectionStrategy('trae'), 'priority')

  await store.setSelectionStrategy('trae', 'priority')
  assert.equal(writes(), 0, 'setting the default priority strategy must not trigger a write')

  await store.setSelectionStrategy('trae', 'round-robin')
  assert.equal(store.getSelectionStrategy('trae'), 'round-robin')
  assert.deepEqual(read().selectionStrategies, { trae: 'round-robin' })
  assert.equal(writes(), 1)

  await store.setSelectionStrategy('trae', 'round-robin')
  assert.equal(writes(), 1, 'setting an unchanged strategy must not rewrite the document')

  await store.setSelectionStrategy('trae', 'priority')
  assert.equal(store.getSelectionStrategy('trae'), 'priority')
  assert.deepEqual(read().selectionStrategies, {}, 'reverting to priority deletes the key')
  assert.equal(writes(), 2)
})

test('backup export/import preserves selectionStrategies and tolerates legacy backups without them', async () => {
  const { store } = memoryStore({
    accounts: [{ id: 'a', provider: 'trae', credentialRef: 'TRAE_ACCOUNT_AAAAAA' }],
    disabledModels: {},
    selectionStrategies: { trae: 'round-robin', loomy: 'quota-aware' },
  })
  const credentials = {
    resolve: async () => ({ value: '{"token":"ok"}' }),
    set: async () => {},
  }
  const { payload } = await exportBackup({ index: store, credentials, credentialRef: ref => ref })
  assert.deepEqual(payload.selectionStrategies, { trae: 'round-robin', loomy: 'quota-aware' })
  assert.doesNotThrow(() => assertBackupPayload(payload))

  // Malformed selectionStrategies rejected before touching state.
  assert.throws(
    () => assertBackupPayload({ ...payload, selectionStrategies: [] }),
    error => error instanceof BackupFormatError && /selectionStrategies field is invalid/.test(error.message),
  )
  assert.throws(
    () => assertBackupPayload({ ...payload, selectionStrategies: null }),
    error => error instanceof BackupFormatError && /selectionStrategies field is invalid/.test(error.message),
  )

  // Import restores strategies into a fresh store.
  const target = memoryStore({ accounts: [], disabledModels: {} })
  await importBackup({ credentials, index: target.store, credentialRef: ref => ref, payload })
  assert.equal(target.store.getSelectionStrategy('trae'), 'round-robin')
  assert.equal(target.store.getSelectionStrategy('loomy'), 'quota-aware')

  // Legacy backup omitting selectionStrategies preserves existing opt-in strategies.
  const legacyPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: '2026-11-22T00:00:00.000Z',
    credentials: { TRAE_ACCOUNT_AAAAAA: '{"token":"ok"}' },
    accounts: [{ id: 'a', provider: 'trae', credentialRef: 'TRAE_ACCOUNT_AAAAAA' }],
    disabledModels: {},
  }
  assert.equal(strategiesFromPayload(legacyPayload), undefined)
  await importBackup({ credentials, index: target.store, credentialRef: ref => ref, payload: legacyPayload })
  assert.equal(target.store.getSelectionStrategy('trae'), 'round-robin')
})
