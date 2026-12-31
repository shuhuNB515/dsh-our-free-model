import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { GUIDE_SORT_MODES, GUIDE_TASKS, buildGuideSpeedMap, guideFiltersFor, guideAvailability, guideMeasurement, guideSpeedMetrics, selectGuideModels } from '../src/model-guide.js'
import { readClientSource } from './build-client.mjs'
import fs from 'node:fs'

test('NVIDIA embedding entries stay out of all chat recommendations', () => {
  const registry = JSON.parse(fs.readFileSync(new URL('../src/providers/registry.json', import.meta.url), 'utf8'))
  const provider = registry.find(row => row.id === 'eac_models')
  const embeddings = provider.models
    .filter(row => row.kind === 'embedding')
    .map(row => ({ id: `eac_models/${row.id}`, name: row.name, channel: 'eac', kind: row.kind, routable: true }))
  assert.equal(embeddings.length, 2)
  for (const task of GUIDE_TASKS) assert.equal(selectGuideModels(embeddings, guideFiltersFor(task)).total, 0)
})

const model = (id, facts = {}) => ({ id, name: id, channel: 'test', routable: true, reasoning: true, contextWindow: 262144, maxOutput: 32768, ...facts })

test('task presets enforce declared capacities and capabilities', () => {
  const catalog = [model('full', { vision: true }), model('no-reasoning', { reasoning: false }), model('small', { contextWindow: 16384 }), model('short-output', { maxOutput: 4096 })]
  for (const task of ['code', 'creative']) assert.deepEqual(selectGuideModels(catalog, guideFiltersFor(task)).recommendations.map(row => row.model.id), ['full'])
  assert.equal(selectGuideModels(catalog, guideFiltersFor('document')).total, 2)
  assert.deepEqual(selectGuideModels(catalog, guideFiltersFor('vision')).recommendations.map(row => row.model.id), ['full'])
  assert.equal(GUIDE_TASKS.length, 4)
})

test('available models precede unprobed and unavailable rows even without TTFT', () => {
  const catalog = [model('unavailable', { availability: 'unavailable', availabilitySource: 'manual', ttftMs: 1 }), model('unknown-fast', { availabilitySource: 'probe', ttftMs: 1 }), model('available-unknown-time', { availability: 'available' }), model('available-measured', { availability: 'available', availabilitySource: 'manual', ttftMs: 900 }), model('hidden', { routable: false, availability: 'available', availabilitySource: 'manual', ttftMs: 0 })]
  const filters = { ...guideFiltersFor('code'), routable: 'all' }
  assert.deepEqual(selectGuideModels(catalog, filters).recommendations.map(row => row.model.id), ['available-measured', 'available-unknown-time', 'unknown-fast'])
})

test('unknown, null and invalid capacities never pass a positive threshold', () => {
  for (const contextWindow of [undefined, null, 0, -1, NaN, Infinity, '262144']) {
    assert.equal(selectGuideModels([model('unknown', { contextWindow })], guideFiltersFor('document')).total, 0)
  }
  assert.equal(selectGuideModels([], guideFiltersFor('code')).total, 0)
})

test('visual selection requires explicit support; no means false, not missing', () => {
  const catalog = [model('yes', { vision: true }), model('no', { vision: false }), model('unknown')]
  assert.deepEqual(selectGuideModels(catalog, guideFiltersFor('vision')).recommendations.map(row => row.model.id), ['yes'])
  assert.deepEqual(selectGuideModels(catalog, { ...guideFiltersFor('vision'), vision: 'no' }).recommendations.map(row => row.model.id), ['no'])
})

test('availability filters distinguish listing, transport failure and throttling', () => {
  const catalog = [model('listed', { availability: 'unknown', availabilitySource: 'listing' }), model('unknown'), model('throttled', { availability: 'throttled' }), model('transport', { availabilityState: 'transport-unavailable' })]
  for (const availability of ['listed', 'unknown', 'throttled', 'transport-unavailable']) {
    const result = selectGuideModels(catalog, { ...guideFiltersFor('code'), availability })
    assert.equal(result.total, 1)
    assert.equal(guideAvailability(result.recommendations[0].model), availability)
  }
})

test('TTFT is local evidence and missing sample or timestamp stays unknown', () => {
  assert.deepEqual(guideMeasurement(model('m', { availabilitySource: 'manual', ttftMs: 0, probedAt: 1234, sample: 'OK' })), { ttftMs: 0, at: 1234, sample: 'OK' })
  assert.deepEqual(guideMeasurement(model('m', { availabilitySource: 'listing', ttftMs: 1, probedAt: 1234, sample: 'OK' })), { ttftMs: undefined, at: undefined, sample: undefined })
  assert.deepEqual(guideMeasurement(model('m', { availabilitySource: 'probe', ttftMs: 300 })), { ttftMs: 300, at: undefined, sample: undefined })
})

test('selection is bounded, deterministic and does not mutate input', () => {
  const catalog = ['c', 'b', 'a', 'd'].map(id => model(id))
  const before = structuredClone(catalog)
  const result = selectGuideModels(catalog, guideFiltersFor('code'))
  assert.equal(result.total, 4)
  assert.deepEqual(result.models.map(row => row.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(result.recommendations.map(row => row.model.id), ['a', 'b', 'c'])
  assert.deepEqual(catalog, before)
  assert.deepEqual(result.recommendations[0].reasons, { vision: false, reasoning: true, minContext: 32768, minOutput: 8192, routable: true })
})

test('the full fact-matched list stays ordered while recommendations stay bounded', () => {
  const catalog = ['e', 'd', 'c', 'b', 'a'].map(id => model(id))
  const result = selectGuideModels(catalog, guideFiltersFor('code'))
  assert.equal(result.models.length, 5)
  assert.equal(result.recommendations.length, 3)
  assert.deepEqual(result.models.map(row => row.id), ['a', 'b', 'c', 'd', 'e'])
})

test('the plugin embeds the same pure rules consumed by the desktop', () => {
  const part = readClientSource().parts.find(entry => entry.name === 'src/model-guide.js')
  assert.ok(part)
  const shared = vm.runInNewContext(`${part.bytes.toString('utf8')}\n({ guideFiltersFor, selectGuideModels })`)
  const catalog = [model('vision', { vision: true }), model('text')]
  for (const task of GUIDE_TASKS) {
    assert.deepEqual(JSON.parse(JSON.stringify(shared.selectGuideModels(catalog, shared.guideFiltersFor(task)))), selectGuideModels(catalog, guideFiltersFor(task)))
  }
})

test('the plugin guide opens the owning page even when several channels share a picker route', () => {
  let bundle
  const window = {
    __ModuleLoader__: { load: value => { bundle = value } },
    localStorage: { getItem: key => key === 'ofm.tab' ? 'guide' : null },
  }
  vm.runInNewContext(readClientSource().bytes.toString('utf8'), { window })
  let cursor = 0
  const state = []
  const actions = []
  const react = {
    createElement(type, props, ...children) {
      if (children.includes('guide.openModels')) actions.push(props.onClick)
      return { type, props, children }
    },
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useRef: current => ({ current }),
    useCallback: callback => callback,
    useMemo: compute => compute(),
    useEffect() {},
  }
  const { Shell } = bundle.factory(() => react).__test
  const cases = [
    [{ channel: 'combo' }, 'routing'],
    [{ channel: 'subscription', nativeProvider: true }, 'studio'],
    [{ channel: 'subscription' }, 'workspace'],
    [{ channel: 'trae', accountChannel: true }, 'channels'],
    [{ channel: 'aggregate' }, 'aggregate'],
    [{ channel: 'eac' }, 'eac'],
    [{ channel: 'anonymous' }, 'free'],
    [{ channel: 'extension' }, 'free'],
    [{ channel: 'kilo' }, 'free'],
    [{ channel: undefined }, 'free'],
  ]
  for (const route of ['our-free-model', 'our-free-model-region']) {
    for (const [facts, target] of cases) {
      state.length = 0
      const data = { settings: { enabled: true }, catalog: [model('candidate', { route, ...facts })] }
      const render = () => {
        cursor = 0
        return Shell({ t: key => key, data }).children.find(node => node?.props?.role === 'tabpanel')
      }
      const guide = render().children[0]
      guide.type(guide.props)
      assert.equal(actions.length, 1)
      actions.pop()()
      const selected = render()
      assert.equal(selected.props['aria-labelledby'], `ofm-tab-${target}`, `${route}: ${JSON.stringify(facts)}`)
      const page = selected.children[0]
      if (target === 'workspace') assert.equal(page.props.section, 'accounts')
      if (target === 'studio') assert.match(page.type(page.props).props.src, /\/studio\/\?page=native$/)
    }
  }
})

test('guideSpeedMetrics never fabricates unmeasured speeds or trusts listing estimates', () => {
  assert.deepEqual(
    guideSpeedMetrics(model('listed', { availabilitySource: 'listing', ttftMs: 50, tps: 120, p50Ms: 40 })),
    { ttftMs: undefined, p50TtftMs: undefined, tps: undefined, sampleCount: 0 },
  )
  assert.deepEqual(
    guideSpeedMetrics(
      model('local', { availabilitySource: 'probe', ttftMs: 180, tps: -5, p50Ms: NaN }),
      { avgTtftMs: 220, tps: 64, p50TtftMs: 195, sampleCount: 3 },
    ),
    { ttftMs: 180, p50TtftMs: 195, tps: 64, sampleCount: 3 },
  )
})

test('buildGuideSpeedMap computes true P50 TTFT from successful local samples only', () => {
  const map = buildGuideSpeedMap({
    models: [
      { model: 'odd-model', avgTtftMs: 300, tps: 55 },
      { model: 'even-model', avgTtftMs: 250, tps: 72 },
      { model: 'failed-only', avgTtftMs: null, tps: null },
    ],
    samples: [
      { model: 'odd-model', ok: true, ttftMs: 400 },
      { model: 'odd-model', ok: true, ttftMs: 100 },
      { model: 'odd-model', ok: true, ttftMs: 220 },
      { model: 'odd-model', ok: false, ttftMs: 5 },
      { model: 'odd-model', ok: true, ttftMs: null },
      { model: 'even-model', ok: true, ttftMs: 100 },
      { model: 'even-model', ok: true, ttftMs: 201 },
      { model: 'failed-only', ok: false, ttftMs: 10 },
      { model: 'failed-only', ok: true, ttftMs: -1 },
      { model: 'failed-only', ok: true, ttftMs: NaN },
    ],
  })
  assert.deepEqual(map.get('odd-model'), { avgTtftMs: 300, tps: 55, p50TtftMs: 220, sampleCount: 3 })
  assert.deepEqual(map.get('even-model'), { avgTtftMs: 250, tps: 72, p50TtftMs: 151, sampleCount: 2 })
  assert.deepEqual(map.get('failed-only'), { avgTtftMs: undefined, tps: undefined, p50TtftMs: undefined, sampleCount: 0 })
})

test('speed ranking modes sort by local TTFT, TPS, and P50 while keeping unmeasured models last', () => {
  assert.deepEqual([...GUIDE_SORT_MODES], ['default', 'ttft', 'tps', 'p50'])
  const catalog = [
    model('unmeasured', { availability: 'available' }),
    model('slow-ttft-fast-tps', { availability: 'available', availabilitySource: 'manual', ttftMs: 600, testModelId: 'alias/slow-ttft' }),
    model('fast-ttft-slow-tps', { availability: 'available', availabilitySource: 'probe', ttftMs: 120 }),
    model('unavailable-instant', { availability: 'unavailable', availabilitySource: 'manual', ttftMs: 10 }),
  ]
  const stats = {
    models: [
      { model: 'alias/slow-ttft', tps: 95 },
      { model: 'fast-ttft-slow-tps', tps: 28 },
      { model: 'unavailable-instant', tps: 300 },
    ],
    samples: [
      { model: 'alias/slow-ttft', ok: true, ttftMs: 520 },
      { model: 'alias/slow-ttft', ok: true, ttftMs: 640 },
      { model: 'fast-ttft-slow-tps', ok: true, ttftMs: 140 },
      { model: 'fast-ttft-slow-tps', ok: true, ttftMs: 160 },
      { model: 'unavailable-instant', ok: true, ttftMs: 12 },
    ],
  }
  const filters = { ...guideFiltersFor('code'), availability: 'all' }
  assert.deepEqual(
    selectGuideModels(catalog, filters, { sortBy: 'ttft', stats }).models.map(row => row.id),
    ['fast-ttft-slow-tps', 'slow-ttft-fast-tps', 'unmeasured', 'unavailable-instant'],
  )
  assert.deepEqual(
    selectGuideModels(catalog, filters, { sortBy: 'tps', stats }).models.map(row => row.id),
    ['slow-ttft-fast-tps', 'fast-ttft-slow-tps', 'unmeasured', 'unavailable-instant'],
  )
  assert.deepEqual(
    selectGuideModels(catalog, filters, { sortBy: 'p50', stats }).models.map(row => row.id),
    ['fast-ttft-slow-tps', 'slow-ttft-fast-tps', 'unmeasured', 'unavailable-instant'],
  )
})

test('plugin GuidePage renders local P50 TTFT, decode TPS, and speed sort options from Shell stats', () => {
  let bundle
  const window = {
    __ModuleLoader__: { load: value => { bundle = value } },
    localStorage: { getItem: key => key === 'ofm.tab' ? 'guide' : null },
  }
  vm.runInNewContext(readClientSource().bytes.toString('utf8'), { window })
  const state = []
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => {
      const slot = cursor++
      if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
      return [state[slot], value => { state[slot] = typeof value === 'function' ? value(state[slot]) : value }]
    },
    useEffect: () => {},
    useMemo: factory => factory(),
    useRef: current => ({ current }),
    useCallback: fn => fn,
  }
  const { Shell } = bundle.factory(() => react).__test
  const data = {
    settings: { enabled: true },
    catalog: [model('fast-model', { availability: 'available', availabilitySource: 'probe', ttftMs: 120 })],
  }
  const stats = {
    data: {
      models: [{ model: 'fast-model', tps: 88 }],
      samples: [{ model: 'fast-model', ok: true, ttftMs: 135 }],
    },
  }
  cursor = 0
  const panel = Shell({ t: key => key, data, stats }).children.find(node => node?.props?.role === 'tabpanel')
  const guide = panel.children[0]
  const tree = JSON.stringify(guide.type(guide.props))
  assert.match(tree, /guide\.sortP50/)
  assert.match(tree, /guide\.sortTps/)
  assert.match(tree, /135 ms/)
  assert.match(tree, /88 tok\/s/)
})
