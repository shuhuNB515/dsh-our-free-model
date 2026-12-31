/** @typedef {{ id: string, kind?: string, testModelId?: string, name?: string, channel?: string, route?: string | null, routable?: boolean, vision?: boolean, reasoning?: boolean, contextWindow?: number, maxOutput?: number, availability?: string, availabilityState?: string, availabilitySource?: string, ttftMs?: number | null, tps?: number | null, tokensPerSecond?: number | null, p50Ms?: number | null, p50TtftMs?: number | null, probedAt?: number, sample?: string }} GuideModel */
/** @typedef {{ availability: string, routable: string, vision: string, reasoning: string, minContext: number, minOutput: number }} GuideFilters */
/** @typedef {{ avgTtftMs?: number, tps?: number, p50TtftMs?: number, sampleCount: number }} GuideSpeedStats */

export const GUIDE_TASKS = Object.freeze(['code', 'creative', 'document', 'vision'])
export const GUIDE_SORT_MODES = Object.freeze(['default', 'ttft', 'tps', 'p50'])

/** @param {string} task @returns {GuideFilters} */
export function guideFiltersFor(task) {
  return {
    availability: 'all', routable: 'yes', vision: task === 'vision' ? 'yes' : 'all',
    reasoning: task === 'code' || task === 'creative' ? 'yes' : 'all',
    minContext: task === 'document' ? 200_000 : 32_768,
    minOutput: task === 'vision' ? 0 : 8192,
  }
}

/** @param {unknown} value */
function guidePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** @param {unknown} value */
function guideNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** @param {GuideModel} model */
export function guideModelKey(model) {
  return model.testModelId ?? `${model.channel ?? ''}:${model.id}`
}

/** @param {GuideModel} model */
export function guideAvailability(model) {
  if (model.availabilityState === 'transport-unavailable') return 'transport-unavailable'
  if (model.availability === 'unknown' && model.availabilitySource === 'listing') return 'listed'
  return ['available', 'listed', 'unavailable', 'throttled', 'region-blocked'].includes(model.availability ?? '')
    ? model.availability : 'unknown'
}

/** @param {GuideModel} model */
export function guideMeasurement(model) {
  const local = ['manual', 'probe', 'passive'].includes(model.availabilitySource ?? '')
  return {
    ttftMs: local && typeof model.ttftMs === 'number' && Number.isFinite(model.ttftMs) && model.ttftMs >= 0 ? model.ttftMs : undefined,
    at: local ? guidePositive(model.probedAt) : undefined,
    sample: local && typeof model.sample === 'string' && model.sample.trim() ? model.sample : undefined,
  }
}

/** @param {number[]} values */
function guideMedian(values) {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((left, right) => left - right)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}

/**
 * Index local `/stats` rows and per-call samples by model id, computing true
 * local P50 TTFT from successful samples without fabricating missing metrics.
 *
 * @param {ReadonlyMap<string, GuideSpeedStats> | readonly Record<string, any>[] | { models?: readonly Record<string, any>[], samples?: readonly Record<string, any>[] } | null | undefined} stats
 * @returns {Map<string, GuideSpeedStats>}
 */
export function buildGuideSpeedMap(stats) {
  if (stats instanceof Map) return stats
  /** @type {Map<string, GuideSpeedStats>} */
  const map = new Map()
  const models = Array.isArray(stats) ? stats : Array.isArray(stats?.models) ? stats.models : []
  const samples = Array.isArray(stats) ? [] : Array.isArray(stats?.samples) ? stats.samples : []
  for (const row of models) {
    if (!row || typeof row.model !== 'string' || row.model.length === 0 || map.has(row.model)) continue
    map.set(row.model, {
      avgTtftMs: guideNonNegative(row.avgTtftMs),
      tps: guidePositive(row.tps),
      p50TtftMs: guideNonNegative(row.p50TtftMs ?? row.p50Ms),
      sampleCount: 0,
    })
  }
  /** @type {Map<string, number[]>} */
  const buckets = new Map()
  for (const sample of samples) {
    if (!sample || typeof sample.model !== 'string' || sample.model.length === 0 || sample.ok !== true) continue
    const ttftMs = guideNonNegative(sample.ttftMs)
    if (ttftMs === undefined) continue
    const list = buckets.get(sample.model)
    if (list) list.push(ttftMs)
    else buckets.set(sample.model, [ttftMs])
  }
  for (const [modelId, values] of buckets) {
    const existing = map.get(modelId) ?? { avgTtftMs: undefined, tps: undefined, p50TtftMs: undefined, sampleCount: 0 }
    const p50TtftMs = guideMedian(values)
    map.set(modelId, {
      ...existing,
      p50TtftMs: p50TtftMs ?? existing.p50TtftMs,
      sampleCount: values.length,
    })
  }
  return map
}

/**
 * Resolve a model's stats entry across its canonical id, testModelId, and guide key.
 *
 * @param {GuideModel} model
 * @param {ReadonlyMap<string, GuideSpeedStats> | undefined} statsMap
 * @returns {GuideSpeedStats | undefined}
 */
export function lookupGuideSpeedStats(model, statsMap) {
  if (!(statsMap instanceof Map)) return undefined
  return statsMap.get(model.id)
    ?? (typeof model.testModelId === 'string' && model.testModelId.length > 0 ? statsMap.get(model.testModelId) : undefined)
    ?? statsMap.get(guideModelKey(model))
}

/**
 * Extract local-only speed metrics for ranking and comparison.
 * Never fabricates speeds for unmeasured models.
 *
 * @param {GuideModel} model
 * @param {{ avgTtftMs?: number | null, tps?: number | null, p50Ms?: number | null, p50TtftMs?: number | null, sampleCount?: number }} [statsRow]
 */
export function guideSpeedMetrics(model, statsRow) {
  const local = ['manual', 'probe', 'passive'].includes(model.availabilitySource ?? '')
  const measurement = guideMeasurement(model)
  const ttftMs = measurement.ttftMs ?? guideNonNegative(statsRow?.avgTtftMs)
  const tps = (local ? guidePositive(model.tps ?? model.tokensPerSecond) : undefined) ?? guidePositive(statsRow?.tps)
  const p50TtftMs = (local ? guideNonNegative(model.p50TtftMs ?? model.p50Ms) : undefined) ?? guideNonNegative(statsRow?.p50TtftMs ?? statsRow?.p50Ms)
  const sampleCount = typeof statsRow?.sampleCount === 'number' && Number.isSafeInteger(statsRow.sampleCount) && statsRow.sampleCount > 0 ? statsRow.sampleCount : 0
  return { ttftMs, p50TtftMs, tps, sampleCount }
}

/** @param {GuideModel} model */
function guideAvailabilityOrder(model) {
  if (model.routable !== true) return 3
  const state = guideAvailability(model)
  if (state === 'available') return 0
  return state === 'listed' || state === 'unknown' ? 1 : 2
}

/** @param {GuideModel} left @param {GuideModel} right */
export function compareGuideModels(left, right) {
  const state = guideAvailabilityOrder(left) - guideAvailabilityOrder(right)
  if (state) return state
  const leftTime = guideMeasurement(left).ttftMs
  const rightTime = guideMeasurement(right).ttftMs
  if (leftTime !== undefined && rightTime === undefined) return -1
  if (leftTime === undefined && rightTime !== undefined) return 1
  if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) return leftTime - rightTime
  return (guidePositive(right.contextWindow) ?? 0) - (guidePositive(left.contextWindow) ?? 0)
    || (guidePositive(right.maxOutput) ?? 0) - (guidePositive(left.maxOutput) ?? 0)
    || guideModelKey(left).localeCompare(guideModelKey(right), 'en')
}

/**
 * @param {GuideModel} left
 * @param {GuideModel} right
 * @param {'default' | 'ttft' | 'tps' | 'p50'} sortBy
 * @param {Map<string, GuideSpeedStats>} statsMap
 */
function compareGuideModelsByMode(left, right, sortBy, statsMap) {
  if (sortBy === 'default') return compareGuideModels(left, right)
  const state = guideAvailabilityOrder(left) - guideAvailabilityOrder(right)
  if (state) return state
  const leftMetrics = guideSpeedMetrics(left, lookupGuideSpeedStats(left, statsMap))
  const rightMetrics = guideSpeedMetrics(right, lookupGuideSpeedStats(right, statsMap))
  const leftValue = sortBy === 'tps' ? leftMetrics.tps : sortBy === 'p50' ? leftMetrics.p50TtftMs : leftMetrics.ttftMs
  const rightValue = sortBy === 'tps' ? rightMetrics.tps : sortBy === 'p50' ? rightMetrics.p50TtftMs : rightMetrics.ttftMs
  if (leftValue !== undefined && rightValue === undefined) return -1
  if (leftValue === undefined && rightValue !== undefined) return 1
  if (leftValue !== undefined && rightValue !== undefined && leftValue !== rightValue) {
    return sortBy === 'tps' ? rightValue - leftValue : leftValue - rightValue
  }
  return compareGuideModels(left, right)
}

/**
 * @param {GuideModel[]} catalog
 * @param {GuideFilters} filters
 * @param {{ sortBy?: string, stats?: ReadonlyMap<string, GuideSpeedStats> | { models?: readonly Record<string, any>[], samples?: readonly Record<string, any>[] } | null, statsModels?: readonly Record<string, any>[] | ReadonlyMap<string, any>, statsSamples?: readonly Record<string, any>[] }} [options]
 */
export function selectGuideModels(catalog, filters, options = {}) {
  const threshold = (/** @type {unknown} */ value) => guidePositive(value) ?? 0
  const sortBy = GUIDE_SORT_MODES.includes(options?.sortBy ?? '') ? /** @type {'default' | 'ttft' | 'tps' | 'p50'} */ (options.sortBy) : 'default'
  const statsMap = options?.stats !== undefined
    ? buildGuideSpeedMap(options.stats)
    : options?.statsModels instanceof Map
      ? options.statsModels
      : buildGuideSpeedMap({ models: options?.statsModels, samples: options?.statsSamples })
  const matches = catalog.filter(model =>
    model.kind !== 'embedding'
    && (filters.availability === 'all' || guideAvailability(model) === filters.availability)
    && (filters.routable === 'all' || model.routable === (filters.routable === 'yes'))
    && (filters.vision === 'all' || model.vision === (filters.vision === 'yes'))
    && (filters.reasoning === 'all' || model.reasoning === (filters.reasoning === 'yes'))
    && (threshold(filters.minContext) === 0 || (guidePositive(model.contextWindow) ?? 0) >= threshold(filters.minContext))
    && (threshold(filters.minOutput) === 0 || (guidePositive(model.maxOutput) ?? 0) >= threshold(filters.minOutput)))
    .sort((left, right) => compareGuideModelsByMode(left, right, sortBy, statsMap))
  return {
    total: matches.length,
    // Keep the complete fact-filtered list available to the page. The first
    // three rows remain a compact recommendation view for callers that need a
    // bounded result, while the guide itself can show every matching model.
    models: matches,
    recommendations: matches.slice(0, 3).map(model => ({
      model,
      reasons: {
        vision: filters.vision === 'yes', reasoning: filters.reasoning === 'yes',
        minContext: threshold(filters.minContext), minOutput: threshold(filters.minOutput),
        routable: model.routable === true,
      },
    })),
  }
}
