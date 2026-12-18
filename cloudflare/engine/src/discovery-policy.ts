import { taskAttemptRejections } from './attempt-policy.js'
import { selectedTaskOccurrence, assertNoUnprovenTaskAbandonment, acceptedTaskExecutionId } from './task-occurrences.js'
import { persistedTerminalTaskFailures } from './execution-failures.js'
import type { AvailabilityBoundary, ExperimentDefinition, RunState, StageDefinition, WaveReceipt } from './contracts.js'
import { discoveryDeadline, type DiscoveryWaits } from './discovery-clock.js'
import { discoveryPoolIds } from './manifest-amendment.js'
import { configuredResearchTaskPoolId } from './research-scheduler.js'
import { admissionPaused } from './run-control-state.js'
import { remainingRecordedCostUsd, sealedWaveRecordedCostUsd } from './discovery-cost.js'
import { rejectionConsumesRepairAttempt } from './execution-budget.js'
import { isSteeringPool, steeringStop } from './steering.js'

export type DiscoveryPolicyState = Pick<RunState, 'journal' | 'runId' | 'rootCreatedAt' | 'modelStartedAt' | 'stageEndReceipts' | 'artifacts'
  | 'executionAuthority' | 'waveAdmission' | 'rejectedAttempts' | 'waveReceipts' | 'discoveryScheduler' | 'budget' | 'controls' | 'inFlightAgentAttempts'>

export function discoveryReceiptTaskIds(
  state: Pick<RunState, 'artifacts'>, stage: StageDefinition,
  receipt: Pick<WaveReceipt, 'waveId' | 'artifactRefs' | 'taskOccurrences'> & { poolId?: string },
): readonly string[] {
  assertNoUnprovenTaskAbandonment(receipt)
  if (receipt.artifactRefs !== undefined) return [...new Set(receipt.artifactRefs.map(reference => {
    const record = state.artifacts.find(record => record.id === reference.id && record.contentDigest === reference.contentDigest)
    if (record === undefined) throw new Error('historical cohort result membership is missing')
    return record.taskId
  }))]
  const wave = stage.waves.find(candidate => candidate.id === receipt.waveId)
  if (wave === undefined) return []
  return wave.tasks.filter(task => receipt.poolId === undefined
    || configuredResearchTaskPoolId(task) === receipt.poolId).map(task => task.id)
}


/** How many discovery waves a pool runs: through the last wave that has one of its tasks. A pool with its own
 * wave count has no tasks after it; in other releases every pool runs every wave. */
export function discoveryPoolWaveCount(stage: StageDefinition, poolId: string): number {
  for (let index = stage.waves.length - 1; index >= 0; index--) {
    if (stage.waves[index]!.tasks.some(task => configuredResearchTaskPoolId(task) === poolId)) return index + 1
  }
  return 0
}

export function discoveryCostEstimate(state: DiscoveryPolicyState, stage: StageDefinition, poolId: string): number {
  const receipt = state.waveReceipts.filter(value => value.stageId === stage.id && value.poolId === poolId).at(-1)
  return receipt === undefined ? 0 : sealedWaveRecordedCostUsd(receipt, state.artifacts, state.rejectedAttempts,
    discoveryReceiptTaskIds(state, stage, receipt))
}

/** Reserves the initial cohort before any peer dispatches; repairs reserve nothing (see discoveryRepairAllowed). */
export function discoveryAdmissionAllowed(definition: ExperimentDefinition, state: DiscoveryPolicyState,
  poolId: string, availability: readonly AvailabilityBoundary[], now: number, inheritedWaits: DiscoveryWaits = []): boolean {
  if (persistedTerminalTaskFailures(state).size > 0) return false
  const scheduler = state.discoveryScheduler, stage = definition.stages.find(value => value.id === scheduler?.stageId)
  const progress = scheduler?.pools.find(value => value.poolId === poolId)
  const deadline = discoveryDeadline(definition, state, inheritedWaits)
  if (stage?.kind !== 'discovery' || progress === undefined || !discoveryPoolIds(definition).includes(poolId)
    || !Number.isFinite(now) || !Number.isFinite(deadline) || now >= deadline
    || progress.parked || progress.nextWaveIndex >= discoveryPoolWaveCount(stage, poolId)
    // The operator closed discovery: admitted work finishes, nothing new starts.
    || state.controls?.discoveryClose?.stageId === stage.id
    || scheduler!.admissions.some(value => value.poolId === poolId) || availability.some(value => value.poolId === poolId)) return false
  const tasks = stage.waves[progress.nextWaveIndex]!.tasks.filter(task => configuredResearchTaskPoolId(task) === poolId)
  if (tasks.length === 0 || admissionPaused(state, stage.id, tasks)) return false
  // Steering: discovery stops once the judge's runs stay flat (steering.ts).
  if (steeringStop(definition, sealedAccepted(state)) !== undefined) return false
  if (isSteeringPool(definition, poolId)) {
    if (!steeringWaveReady(definition, state, stage, poolId, now)) return false
  } else {
    if (!poolWaitSettled(definition, state, stage, poolId, availability)) return false
    if (definition.waveZeroBarrier === true && progress.nextWaveIndex === 1 && !waveZeroSettled(definition, state, stage, availability)) return false
    if (!steeringRunSettled(definition, state, stage, poolId, availability, now)) return false
  }
  const reservedCalls = scheduler!.admissions.flatMap(value => value.taskIds)
    .filter(taskId => !state.artifacts.some(artifact => artifact.taskId === taskId)).length
  const estimate = discoveryCostEstimate(state, stage, poolId)
  const reservedCost = scheduler!.admissions.reduce((total, admission) => {
    const unfinished = admission.taskIds.some(id => !state.artifacts.some(record => record.taskId === id
        && acceptedTaskExecutionId(record) === admission.taskOccurrences?.find(value => value.taskId === id)?.taskExecutionId))
    return total + (unfinished ? discoveryCostEstimate(state, stage, admission.poolId) : 0)
  }, 0)
  const paid = tasks.filter(task => task.providerClass !== 'deterministic').length
  return state.budget.modelCalls + reservedCalls + paid <= definition.limits.maxModelCalls
    && (definition.limits.maxInputTokens === undefined || state.budget.inputTokens < definition.limits.maxInputTokens)
    && (definition.limits.maxOutputTokens === undefined || state.budget.outputTokens < definition.limits.maxOutputTokens)
    && state.budget.costUsd < definition.limits.maxCostUsd
    && (estimate <= 0 || remainingRecordedCostUsd(definition.limits.maxCostUsd, state.budget.costUsd) >= reservedCost + estimate)
}

/** modelPools[].waitFor: after its wave `afterWave` the pool waits until the other pool has finished `waves`
 * waves, or cannot run more (it has no more, or is unavailable, parked or paused). Only that one wave waits. */
function poolWaitSettled(definition: ExperimentDefinition, state: DiscoveryPolicyState, stage: StageDefinition,
  poolId: string, availability: readonly AvailabilityBoundary[]): boolean {
  const wait = definition.poolWaits?.find(value => value.poolId === poolId)
  const scheduler = state.discoveryScheduler!
  if (wait === undefined || scheduler.pools.find(pool => pool.poolId === poolId)!.nextWaveIndex !== wait.afterWave + 1) return true
  const leader = scheduler.pools.find(pool => pool.poolId === wait.waitForPool)
  if (leader === undefined || !discoveryPoolIds(definition).includes(leader.poolId)) return true
  return leader.nextWaveIndex >= Math.min(wait.waves, discoveryPoolWaveCount(stage, leader.poolId)) || leader.parked
    || availability.some(value => value.poolId === leader.poolId)
    || (!scheduler.admissions.some(admission => admission.poolId === leader.poolId) && admissionPaused(state, stage.id,
      stage.waves[leader.nextWaveIndex]?.tasks.filter(task => configuredResearchTaskPoolId(task) === leader.poolId) ?? []))
}

/** Accepted artifacts of sealed waves: what live and historical decisions both see. */
function sealedAccepted(state: DiscoveryPolicyState): readonly DiscoveryPolicyState['artifacts'][number][] {
  const sealed = new Set(state.waveReceipts.flatMap(receipt => receipt.artifactRefs?.map(ref => ref.id) ?? []))
  return state.artifacts.filter(record => sealed.has(record.id) && record.status === 'accepted')
}

const MINUTE_MS = 60_000

/** steering: the judge's run K starts once another pool has finished wave K. Pools still running wave K are waited
 * for, up to collectMinutes after the first finish (or after the judge's previous run, if that ended later), so pools
 * that finish together are judged together. Pools behind wave K are not waited for: a later run judges their work. */
function steeringWaveReady(definition: ExperimentDefinition, state: DiscoveryPolicyState, stage: StageDefinition,
  poolId: string, now: number): boolean {
  const scheduler = state.discoveryScheduler!, active = new Set(discoveryPoolIds(definition))
  const wave = scheduler.pools.find(pool => pool.poolId === poolId)!.nextWaveIndex
  const waveId = stage.waves[wave]?.id
  const finished = state.waveReceipts.filter(receipt => receipt.stageId === stage.id && receipt.waveId === waveId
    && receipt.poolId !== undefined && receipt.poolId !== poolId && active.has(receipt.poolId))
  if (finished.length === 0) return false
  const running = scheduler.admissions.some(admission => admission.poolId !== poolId && active.has(admission.poolId)
    && admission.waveIndex === wave)
  if (!running) return true
  const previous = state.waveReceipts.filter(receipt => receipt.stageId === stage.id && receipt.poolId === poolId)
    .map(receipt => Date.parse(receipt.completedAt)).filter(Number.isFinite)
  const opened = Math.max(Math.min(...finished.map(receipt => Date.parse(receipt.completedAt)).filter(Number.isFinite)), ...previous)
  return Number.isFinite(opened) && now >= opened + definition.steering!.collectMinutes * MINUTE_MS
}

/** steering: another pool's wave J (J ≥ 1) waits for the judge's run J−1, which reads its wave J−1 and writes its
 * assignment, unless the judge has no such run, cannot run (unavailable or paused), or waitMinutes have passed since
 * the pool finished wave J−1. Then the pool goes on with its newest assignment. */
function steeringRunSettled(definition: ExperimentDefinition, state: DiscoveryPolicyState, stage: StageDefinition,
  poolId: string, availability: readonly AvailabilityBoundary[], now: number): boolean {
  const policy = definition.steering
  if (policy === undefined || !discoveryPoolIds(definition).includes(policy.poolId)) return true
  const scheduler = state.discoveryScheduler!
  const next = scheduler.pools.find(pool => pool.poolId === poolId)!.nextWaveIndex
  const judge = scheduler.pools.find(pool => pool.poolId === policy.poolId)
  const run = next - 1
  if (run < 0 || judge === undefined || run >= discoveryPoolWaveCount(stage, policy.poolId)) return true
  const judging = scheduler.admissions.some(admission => admission.poolId === policy.poolId)
  if (judge.nextWaveIndex > run && !scheduler.admissions.some(admission => admission.poolId === policy.poolId
    && admission.waveIndex === run)) return true
  if (availability.some(value => value.poolId === policy.poolId)) return true
  if (!judging && admissionPaused(state, stage.id, stage.waves[judge.nextWaveIndex]?.tasks
    .filter(task => configuredResearchTaskPoolId(task) === policy.poolId) ?? [])) return true
  const own = state.waveReceipts.filter(receipt => receipt.stageId === stage.id && receipt.poolId === poolId
    && receipt.waveId === stage.waves[run]?.id).map(receipt => Date.parse(receipt.completedAt)).filter(Number.isFinite)
  return own.length === 0 || now >= Math.max(...own) + policy.waitMinutes * MINUTE_MS
}

/** waveZeroBarrier: every pool has finished wave 0, or cannot run it (parked, unavailable, or paused there).
 * The steering pool is not waited for: it judges wave 0 after the others. */
function waveZeroSettled(definition: ExperimentDefinition, state: DiscoveryPolicyState, stage: StageDefinition,
  availability: readonly AvailabilityBoundary[]): boolean {
  const scheduler = state.discoveryScheduler!
  const active = new Set(discoveryPoolIds(definition).filter(poolId => !isSteeringPool(definition, poolId)))
  return scheduler.pools.filter(pool => active.has(pool.poolId)).every(pool => {
    const pending = scheduler.admissions.some(admission => admission.poolId === pool.poolId && admission.waveIndex === 0)
    if (pool.nextWaveIndex >= 1 && !pending) return true
    if (pool.parked || availability.some(value => value.poolId === pool.poolId)) return true
    return pool.nextWaveIndex === 0 && !pending && admissionPaused(state, stage.id,
      stage.waves[0]?.tasks.filter(task => configuredResearchTaskPoolId(task) === pool.poolId) ?? [])
  })
}

export function discoveryRepairAllowed(definition: ExperimentDefinition, state: DiscoveryPolicyState, taskId: string): boolean {
  for (const admission of state.discoveryScheduler?.admissions ?? []) assertNoUnprovenTaskAbandonment(admission)
  const inFlight = state.inFlightAgentAttempts ?? []
  const spent = (id: string) => taskAttemptRejections(state.rejectedAttempts, id,
    selectedTaskOccurrence(state, id).taskExecutionId).some(rejectionConsumesRepairAttempt)
  if (inFlight.some(value => value.taskId === taskId) || !spent(taskId)) return true
  // maxModelCalls stops new cohorts only (D1): a task of an admitted cohort may still correct its
  // output past it. Its attempt limits bound the correction turns.
  return (state.discoveryScheduler?.admissions ?? []).some(value => value.taskIds.includes(taskId))
}

export interface DiscoveryClosureDecision {
  reason: 'two-distinct-complete-saturation-cohorts' | 'phase-deadline' | 'safety-ceiling-reached' | 'measured-budget-inability'
    | 'operator-closed' | 'steering-flat'
  evidence: Record<string, unknown>
}

/** The limits a release with discoveryLimitAction "hold" waits at instead of closing. */
const heldLimits: ReadonlySet<DiscoveryClosureDecision['reason']> = new Set(['phase-deadline', 'safety-ceiling-reached', 'measured-budget-inability'])

/** Same priority and evidence in live execution and historical verification. */
export function discoveryClosureDecision(definition: ExperimentDefinition, state: DiscoveryPolicyState,
  availability: readonly AvailabilityBoundary[], now: number, inheritedWaits: DiscoveryWaits = []): DiscoveryClosureDecision | null {
  if (persistedTerminalTaskFailures(state).size > 0) return null
  const scheduler = state.discoveryScheduler, stage = definition.stages.find(value => value.id === scheduler?.stageId)
  if (stage?.kind !== 'discovery' || scheduler === undefined || scheduler.admissions.length > 0
    || (state.inFlightAgentAttempts?.length ?? 0) > 0 || !Number.isFinite(now)) return null
  const close = state.controls?.discoveryClose
  if (close?.stageId === stage.id) {
    // Before any pause, limit or hold: the operator ended discovery once admitted work finished.
    const active = new Set(discoveryPoolIds(definition))
    return { reason: 'operator-closed', evidence: { commandId: close.commandId, controlRevision: close.revision,
      materialEpoch: scheduler.materialEpoch, pools: scheduler.pools.filter(pool => active.has(pool.poolId))
        .map(pool => ({ poolId: pool.poolId, completedWaves: pool.nextWaveIndex })) } }
  }
  const decision = limitOrSaturationDecision(definition, state, stage, scheduler, availability, now, inheritedWaits)
  // "hold": at a limit, discovery waits for the operator's close or a fork with more waves, time or budget.
  return decision !== null && definition.discoveryLimitAction === 'hold' && heldLimits.has(decision.reason) ? null : decision
}

function limitOrSaturationDecision(definition: ExperimentDefinition, state: DiscoveryPolicyState, stage: StageDefinition,
  scheduler: NonNullable<DiscoveryPolicyState['discoveryScheduler']>, availability: readonly AvailabilityBoundary[], now: number,
  inheritedWaits: DiscoveryWaits): DiscoveryClosureDecision | null {
  // The judge's flat runs end discovery once admitted work has finished (steering.ts).
  const flat = steeringStop(definition, sealedAccepted(state))
  if (flat !== undefined) {
    return { reason: 'steering-flat', evidence: { repeatThreshold: definition.steering!.repeatThreshold,
      flatRunsToStop: definition.steering!.flatRunsToStop, runs: flat.runs } }
  }
  // The steering pool never keeps discovery open by itself: closure looks at the other pools only, after the
  // judge has judged their last finished wave.
  const active = new Set(discoveryPoolIds(definition).filter(poolId => !isSteeringPool(definition, poolId)))
  const progress = scheduler.pools.filter(value => active.has(value.poolId))
  const available = (poolId: string) => !availability.some(value => value.poolId === poolId)
  const waves = new Map(progress.map(pool => [pool.poolId, discoveryPoolWaveCount(stage, pool.poolId)]))
  const hasWaves = (pool: { poolId: string, nextWaveIndex: number }) => pool.nextWaveIndex < waves.get(pool.poolId)!
  if (progress.some(pool => hasWaves(pool) && (!pool.parked || pool.quietEpoch !== scheduler.materialEpoch)
    && available(pool.poolId) && admissionPaused(state, stage.id, stage.waves[pool.nextWaveIndex]!.tasks
      .filter(task => configuredResearchTaskPoolId(task) === pool.poolId)))) return null
  if (definition.steering !== undefined && discoveryPoolIds(definition).includes(definition.steering.poolId)
    && discoveryAdmissionAllowed(definition, state, definition.steering.poolId, availability, now, inheritedWaits)) return null
  const runnable = progress.filter(pool => available(pool.poolId) && hasWaves(pool))
  if (runnable.length > 0 && runnable.every(pool => pool.parked && pool.quietEpoch === scheduler.materialEpoch)) {
    return { reason: 'two-distinct-complete-saturation-cohorts', evidence: { materialEpoch: scheduler.materialEpoch,
      pools: progress.map(pool => ({ poolId: pool.poolId, quietCohorts: pool.quietCohorts, quietEpoch: pool.quietEpoch, parked: pool.parked })) } }
  }
  const deadline = discoveryDeadline(definition, state, inheritedWaits)
  if (!Number.isFinite(deadline)) return null
  if (now >= deadline) return { reason: 'phase-deadline', evidence: { discoveryDeadline: deadline, materialEpoch: scheduler.materialEpoch } }
  if (progress.every(pool => !hasWaves(pool) || !available(pool.poolId))) {
    const sealed = new Set(state.waveReceipts.flatMap(receipt => receipt.artifactRefs?.map(ref => ref.id) ?? []))
    const artifacts = state.artifacts.filter(record => sealed.has(record.id) && record.status === 'accepted' && record.protocol.research !== undefined)
    return { reason: 'safety-ceiling-reached', evidence: { configuredWaves: stage.waves.length,
      // A pool's own wave count is recorded only when it differs, so other runs keep their evidence.
      pools: progress.map(pool => ({ poolId: pool.poolId, completedWaves: pool.nextWaveIndex,
        ...(waves.get(pool.poolId) === stage.waves.length ? {} : { configuredWaves: waves.get(pool.poolId) }) })),
      artifacts: artifacts.map(artifact => artifact.contentDigest).sort() } }
  }
  const estimates = progress.filter(pool => !pool.parked && hasWaves(pool) && available(pool.poolId)).map(pool => {
    const wave = stage.waves[pool.nextWaveIndex]!
    return { poolId: pool.poolId, waveId: wave.id,
      modelCalls: wave.tasks.filter(task => configuredResearchTaskPoolId(task) === pool.poolId && task.providerClass !== 'deterministic').length,
      costUsd: discoveryCostEstimate(state, stage, pool.poolId) }
  })
  const remainingCalls = definition.limits.maxModelCalls - state.budget.modelCalls
  const remainingCostUsd = remainingRecordedCostUsd(definition.limits.maxCostUsd, state.budget.costUsd)
  const hardLimit = state.budget.modelCalls >= definition.limits.maxModelCalls || state.budget.costUsd >= definition.limits.maxCostUsd
    || (definition.limits.maxInputTokens !== undefined && state.budget.inputTokens >= definition.limits.maxInputTokens)
    || (definition.limits.maxOutputTokens !== undefined && state.budget.outputTokens >= definition.limits.maxOutputTokens)
  if (hardLimit || (estimates.length > 0 && estimates.every(estimate => estimate.modelCalls > remainingCalls
    || (estimate.costUsd > 0 && estimate.costUsd > remainingCostUsd)))) {
    return { reason: 'measured-budget-inability', evidence: { budget: state.budget, remainingCalls, remainingCostUsd, estimates } }
  }
  return null
}
