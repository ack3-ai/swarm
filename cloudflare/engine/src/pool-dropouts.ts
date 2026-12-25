import type { RunState, StageDefinition } from './contracts.js'
import { discoveryPoolWaveCount } from './discovery-policy.js'
import { configuredResearchTaskPoolId } from './research-scheduler.js'

/** Optional lanes of one discovery pool that gave up a wave after all their attempts. */
export interface PoolDropout {
  poolId: string
  /** The pool's wave the lanes dropped out of (the stage's wave index). */
  waveIndex: number
  /** The wave number agents see (`Wave:` in the prompt). */
  wave: number
  /** Lanes (research seats) that dropped out of this wave. */
  lanes: readonly number[]
  /** Of those, the lanes that also dropped out of the pool's previous wave. */
  repeated: readonly number[]
}

const dropoutReasons = new Set(['repair-exhausted', 'platform-interruption'])

function droppedLanes(state: Pick<RunState, 'runId' | 'artifacts'>, stage: StageDefinition, poolId: string, waveIndex: number) {
  const tasks = stage.waves[waveIndex]?.tasks.filter(task => configuredResearchTaskPoolId(task) === poolId
    && task.optional === true && task.research !== undefined) ?? []
  // Only this execution's records: a fork does not pause again for drop-outs its source already had.
  return tasks.filter(task => state.artifacts.some(record => record.taskId === task.id && record.stageId === stage.id
    && record.status === 'additive-unavailable' && dropoutReasons.has(record.unavailableReason ?? '')
    && record.execution?.runId === state.runId)).map(task => task.research!.researcher)
}

/** A pool whose optional lanes keep dropping out (a lane that used all its attempts gives up the wave instead of
 * failing the audit) is paused until the operator looks: two or more lanes in one wave, or one lane in two waves
 * in a row. A single drop-out is noise; a repeat usually means the provider, its route or its login is failing,
 * and every further wave would be lost. Returns the drop-out to pause for before the pool's next wave, or null
 * (also when the pool has no wave left or one in flight). */
export function poolDropoutToPause(state: Pick<RunState, 'runId' | 'artifacts' | 'discoveryScheduler'>,
  stage: StageDefinition, poolId: string): PoolDropout | null {
  const scheduler = state.discoveryScheduler
  const progress = scheduler?.pools.find(pool => pool.poolId === poolId)
  if (scheduler === undefined || scheduler.stageId !== stage.id || progress === undefined || progress.nextWaveIndex < 1
    || progress.nextWaveIndex >= discoveryPoolWaveCount(stage, poolId)
    || scheduler.admissions.some(admission => admission.poolId === poolId)) return null
  const waveIndex = progress.nextWaveIndex - 1
  const lanes = droppedLanes(state, stage, poolId, waveIndex)
  if (lanes.length === 0) return null
  const previous = waveIndex === 0 ? [] : droppedLanes(state, stage, poolId, waveIndex - 1)
  const repeated = lanes.filter(lane => previous.includes(lane))
  if (lanes.length < 2 && repeated.length === 0) return null
  const wave = stage.waves[waveIndex]!.tasks.find(task => configuredResearchTaskPoolId(task) === poolId)?.research?.wave ?? waveIndex
  return { poolId, waveIndex, wave, lanes, repeated }
}

/** The pause's command ID: one per pool and wave, so a later repeat after `continue` pauses again. */
export function poolDropoutPauseId(dropout: Pick<PoolDropout, 'poolId' | 'waveIndex'>): string {
  const id = `dropout-pause-w${dropout.waveIndex}-${dropout.poolId}`
  if (id.length <= 100) return id
  // Command IDs fit 100 characters; a long pool ID keeps its start and a hash of the whole.
  let hash = 0x811c9dc5
  for (const char of dropout.poolId) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0
  return `${id.slice(0, 91)}-${hash.toString(16).padStart(8, '0')}`
}

export function poolDropoutPauseReason(dropout: PoolDropout): string {
  const lanes = (list: readonly number[]) => list.map(lane => `research-${lane}`).join(', ')
  const what = dropout.repeated.length > 0
    ? `lane ${lanes(dropout.repeated)} dropped out of wave ${dropout.wave} and of the wave before it`
    : `lanes ${lanes(dropout.lanes)} dropped out of wave ${dropout.wave}`
  return `Paused by the engine: in pool ${dropout.poolId}, ${what} after using all their attempts. `
    + 'Check the pool\'s provider (quota, route or login), then continue the pool, or close discovery.'
}
