import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { canonicalJson, sha256 } from '../src/canonical.js'
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { DiscoverySchedulerState, ExperimentDefinition, RunState } from '../src/contracts.js'
import { discoveryAdmissionAllowed, discoveryClosureDecision, discoveryPoolWaveCount } from '../src/discovery-policy.js'
import { amendDiscoveryProgress, assertAmendmentFrontier } from '../src/manifest-amendment.js'
import { configuredResearchTaskPoolId } from '../src/research-scheduler.js'
import { nativeWorkspaceKey } from '../src/native-workspace.js'
import { createAudit0RunPolicy, runNextWave } from '../src/runner.js'
import { parseRunCommand } from '../src/run-commands.js'
import { assertControlScope } from '../src/run-control-state.js'
import { createControlledMachine } from './support/controlled-machine.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore, runExperiment } from './support/memory-runner.js'
import { restoreSelected } from './support/selected-snapshots.js'

// Feature: optional per-pool discovery waves (modelPools[].waves), within maxDiscoveryWaves.
type Waves = Partial<Record<'luna' | 'deepseek', number>>
function config(waves: Waves, maxDiscoveryWaves = 4, promptLenses = false): { manifest: any, prompts: any } {
  const value: any = structuredClone(document)
  value.id = 'pool-waves'
  value.maxDiscoveryWaves = maxDiscoveryWaves
  value.stopOnSaturation = false
  value.modelPools = value.modelPools.map((pool: any) => ({ ...pool, agents: pool.id === 'luna' ? 2 : 1,
    ...(waves[pool.id as keyof Waves] === undefined ? {} : { waves: waves[pool.id as keyof Waves] }) }))
  Object.assign(value.limits, { maxModelCalls: 10_000, maxInputTokens: 100_000_000, maxOutputTokens: 100_000_000, maxCostUsd: 10_000 })
  return { manifest: value, prompts: promptLenses ? { ...prompts, lenses: [
    { id: 'trust-boundaries', text: 'Trust boundaries: follow each value that a caller or an outside system controls.' },
    { id: 'edge-values', text: 'Edge values: try zero, one, the largest value and empty input, and check rounding.' },
    { id: 'outside-calls', text: 'Outside calls: check every call into code the target does not control.' },
  ] } : prompts }
}
const definition = (waves: Waves, maxDiscoveryWaves = 4, promptLenses = false) => {
  const { manifest, prompts } = config(waves, maxDiscoveryWaves, promptLenses)
  return compile(manifest, prompts).definition
}
const discovery = (value: ExperimentDefinition) => value.stages.find(stage => stage.kind === 'discovery')!
/** Each wave's task ids of one pool. */
const poolTasks = (value: ExperimentDefinition, poolId: string) => discovery(value).waves.map(wave =>
  wave.tasks.filter(task => configuredResearchTaskPoolId(task) === poolId).map(task => task.id))

describe('per-pool discovery waves', () => {
  it('compiles a pool without waves, or with waves equal to maxDiscoveryWaves, exactly as before', () => {
    const plain = definition({})
    expect(canonicalJson(definition({ luna: 4, deepseek: 4 }))).toBe(canonicalJson(plain))
    expect(plain.discoverySafetyCeiling).toBe(4)
    expect(plain.pools.every(pool => !('waves' in pool))).toBe(true)
  })

  it('gives a pool no tasks after its own waves and leaves the other pools unchanged', () => {
    const plain = definition({}), uneven = definition({ deepseek: 2 })
    expect(poolTasks(uneven, 'deepseek').map(tasks => tasks.length)).toEqual([1, 1, 0, 0])
    expect(poolTasks(uneven, 'deepseek').slice(0, 2)).toEqual(poolTasks(plain, 'deepseek').slice(0, 2))
    // The longer pool keeps its lanes, task ids and assignments.
    expect(poolTasks(uneven, 'luna')).toEqual(poolTasks(plain, 'luna'))
    expect(discovery(uneven).waves.map(wave => wave.minSuccessfulTasks)).toEqual([2, 2, 2, 2])
    expect(uneven.discoverySafetyCeiling).toBe(4)
    expect(uneven.pools.every(pool => !('waves' in pool))).toBe(true)
    expect(discoveryPoolWaveCount(discovery(uneven), 'deepseek')).toBe(2)
    expect(discoveryPoolWaveCount(discovery(uneven), 'luna')).toBe(4)
  })

  it('ends discovery at the longest pool when every pool sets fewer waves than the maximum', () => {
    const value = definition({ luna: 3, deepseek: 2 }, 6)
    expect(discovery(value).waves).toHaveLength(3)
    expect(value.discoverySafetyCeiling).toBe(3)
  })

  it('lets an optional pool run on after the required pools have stopped', () => {
    const value = definition({ luna: 1 }, 3)
    expect(poolTasks(value, 'luna').map(tasks => tasks.length)).toEqual([2, 0, 0])
    expect(poolTasks(value, 'deepseek').map(tasks => tasks.length)).toEqual([1, 1, 1])
    expect(discovery(value).waves.map(wave => [wave.minSuccessfulTasks, wave.minDistinctActors])).toEqual([[2, 2], [1, 1], [1, 1]])
  })

  it('deals lenses among the lanes still running', () => {
    const value = definition({ deepseek: 1 }, 3, true)
    const lenses = discovery(value).waves.map(wave => wave.tasks.map(task => task.research!.lens))
    expect(lenses.map(wave => wave.length)).toEqual([3, 2, 2])
    expect(lenses.flat().every(lens => typeof lens === 'string')).toBe(true)
  })

  it.each([
    [{ deepseek: 0 }, 'model pool deepseek waves must be a whole number from 1 to maxDiscoveryWaves (4)'],
    [{ deepseek: 5 }, 'model pool deepseek waves must be a whole number from 1 to maxDiscoveryWaves (4)'],
    [{ deepseek: 1.5 }, 'model pool deepseek waves must be a whole number from 1 to maxDiscoveryWaves (4)'],
    [{ deepseek: '2' }, 'model pool deepseek waves must be a whole number from 1 to maxDiscoveryWaves (4)'],
  ])('rejects waves %j', (waves, message) => {
    const { manifest, prompts } = config(waves as Waves)
    expect(() => compile(manifest, prompts)).toThrow(message)
  })

  it('rejects waves on a pool without discovery agents', () => {
    const { manifest, prompts } = config({ deepseek: 2 })
    manifest.modelPools.find((pool: any) => pool.id === 'deepseek').agents = 0
    expect(() => compile(manifest, prompts)).toThrow('model pool deepseek sets waves but has no discovery agents')
  })

  it('runs each pool for its own waves and closes discovery when both are done', async () => {
    const value = definition({ deepseek: 2 })
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'pool-waves-run')
    const outcome = await runExperiment({ definition: value, machine, provider: new DeterministicAuditProvider(),
      artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy() })
    expect(outcome.state.status).toBe('completed')
    const receipts = outcome.state.waveReceipts.filter(receipt => receipt.stageId === 'discovery')
      .map(receipt => `${receipt.poolId}/${receipt.waveId}`).toSorted()
    expect(receipts).toEqual(['deepseek/wave-0', 'deepseek/wave-1', 'luna/wave-0', 'luna/wave-1', 'luna/wave-2', 'luna/wave-3'])
    expect(outcome.state.stageEndReceipts.find(receipt => receipt.stageIndex === 1)).toMatchObject({
      reason: 'safety-ceiling-reached',
      evidence: { configuredWaves: 4, pools: [
        { poolId: 'deepseek', completedWaves: 2, configuredWaves: 2 },
        { poolId: 'luna', completedWaves: 4 },
      ] },
    })
    // Historical verification recomputes the same stop decision.
    await expect(restoreSelected(machine)).resolves.toBeDefined()
  })

  it('releases a finished pool\'s lane containers while the other pool goes on', async () => {
    const value = definition({ deepseek: 1 })
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'pool-waves-release')
    const base = new DeterministicAuditProvider(), disposed: { workspaceKey: string, lunaWaves: number }[] = []
    const provider = { run: (request: any) => base.run(request), disposeWorkspace: async ({ workspaceKey }: { workspaceKey: string }) => {
      const lunaWaves = machine.view().waveReceipts.filter(receipt => receipt.stageId === 'discovery' && receipt.poolId === 'luna').length
      disposed.push({ workspaceKey, lunaWaves })
    } }
    const outcome = await runExperiment({ definition: value, machine, provider: provider as any,
      artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy() })
    expect(outcome.state.status).toBe('completed')
    const deepseekLanes = [...new Set(await Promise.all(discovery(value).waves.flatMap(wave => wave.tasks)
      .filter(task => configuredResearchTaskPoolId(task) === 'deepseek').map(task => nativeWorkspaceKey(task))))]
    expect(deepseekLanes.length).toBeGreaterThan(0)
    const early = disposed.filter(item => deepseekLanes.includes(item.workspaceKey) && item.lunaWaves < 4)
    expect(early.map(item => item.workspaceKey).toSorted()).toEqual(deepseekLanes.toSorted())
  })

  it('holds every pool\'s wave 1 until all pools finished wave 0 with waveZeroBarrier', async () => {
    const run = async (barrier: boolean) => {
      const { manifest, prompts } = config({}, 3)
      if (barrier) manifest.waveZeroBarrier = true
      const value = compile(manifest, prompts).definition
      expect(value.waveZeroBarrier).toBe(barrier ? true : undefined)
      const machine = await createControlledMachine(value, 'd'.repeat(64), `wave-zero-barrier-${barrier}`)
      const base = new DeterministicAuditProvider(), events: string[] = []
      const provider = { run: async (request: any) => {
        const research = request.task.promptKind === 'research'
        const pool = research ? configuredResearchTaskPoolId(request.task) : undefined, wave = request.task.research?.wave
        if (pool === 'luna' && wave === 1) events.push('luna-wave-1')
        if (pool === 'deepseek' && wave === 0) {
          await new Promise(resolve => setTimeout(resolve, 50))
          events.push('deepseek-wave-0-done')
        }
        return base.run(request)
      } }
      const outcome = await runExperiment({ definition: value, machine, provider: provider as any,
        artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy() })
      expect(outcome.state.status).toBe('completed')
      return events
    }
    const held = await run(true)
    expect(held.indexOf('luna-wave-1')).toBeGreaterThan(held.indexOf('deepseek-wave-0-done'))
    const free = await run(false)
    expect(free.indexOf('luna-wave-1')).toBeLessThan(free.indexOf('deepseek-wave-0-done'))
  })

  it('lets a fork raise a stopped pool\'s waves so it continues', async () => {
    const before = definition({ deepseek: 2 }), after = definition({ deepseek: 4 })
    const stage = discovery(before)
    const scheduler: DiscoverySchedulerState = { stageId: stage.id, materialEpoch: 0, admissions: [], pools: [
      { poolId: 'deepseek', nextWaveIndex: 2, quietCohorts: 0, quietEpoch: 0, parked: false },
      { poolId: 'luna', nextWaveIndex: 2, quietCohorts: 0, quietEpoch: 0, parked: false },
    ] }
    const machine = await createControlledMachine(before, 'd'.repeat(64), 'pool-waves-fork', new Date().toISOString())
    await runNextWave({ definition: before, machine, provider: new DeterministicAuditProvider(), artifactStore: new MemoryArtifactStore() })
    const state: RunState = { ...machine.view(), discoveryScheduler: scheduler }
    const now = Date.now()
    expect(discoveryAdmissionAllowed(before, state, 'deepseek', [], now)).toBe(false)
    expect(discoveryAdmissionAllowed(before, state, 'luna', [], now)).toBe(true)
    assertAmendmentFrontier(before, after, { stageIndex: 1, waveIndex: 0 })
    const amended = { ...state, discoveryScheduler: amendDiscoveryProgress(before, after, scheduler) }
    expect(discoveryAdmissionAllowed(after, amended, 'deepseek', [], now)).toBe(true)
    // Lowering it below the waves already run leaves the pool finished.
    const lowered = definition({ deepseek: 1 })
    expect(discoveryAdmissionAllowed(lowered, { ...state, discoveryScheduler: amendDiscoveryProgress(before, lowered, scheduler) },
      'deepseek', [], now)).toBe(false)
    expect(discoveryClosureDecision(lowered, { ...state, discoveryScheduler: { ...scheduler,
      pools: scheduler.pools.map(pool => ({ ...pool, nextWaveIndex: pool.poolId === 'luna' ? 4 : 2 })) } }, [], now))
      .toMatchObject({ reason: 'safety-ceiling-reached' })
    expect(await sha256(before)).not.toBe(await sha256(after))
  })
  it('caps a pool live with a pause from a wave on, which holds discovery until a continue or a fork', async () => {
    const value = definition({})
    const stage = discovery(value)
    const command = (scope: unknown) => parseRunCommand({ id: 'cap-1', expectedRevision: 0, reason: 'stop deepseek after 2 waves',
      action: 'pause', scope })
    expect(command({ kind: 'pool', poolId: 'deepseek', fromWave: 2 })).toMatchObject({ scope: { fromWave: 2 } })
    for (const fromWave of [0, 1.5, '2']) expect(() => command({ kind: 'pool', poolId: 'deepseek', fromWave })).toThrow('fromWave')
    assertControlScope(value, { kind: 'pool', poolId: 'deepseek', fromWave: 3 })
    // A cap after the pool's last wave would hold nothing.
    expect(() => assertControlScope(value, { kind: 'pool', poolId: 'deepseek', fromWave: 4 })).toThrow('scope does not exist')
    const scheduler: DiscoverySchedulerState = { stageId: stage.id, materialEpoch: 0, admissions: [], pools: [
      { poolId: 'deepseek', nextWaveIndex: 1, quietCohorts: 0, quietEpoch: 0, parked: false },
      { poolId: 'luna', nextWaveIndex: 4, quietCohorts: 0, quietEpoch: 0, parked: false },
    ] }
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'pool-waves-cap', new Date().toISOString())
    await runNextWave({ definition: value, machine, provider: new DeterministicAuditProvider(), artifactStore: new MemoryArtifactStore() })
    const capped = (nextWaveIndex: number): RunState => ({ ...machine.view(), discoveryScheduler: { ...scheduler,
      pools: scheduler.pools.map(pool => pool.poolId === 'deepseek' ? { ...pool, nextWaveIndex } : pool) },
      controls: { revision: 1, pauses: [{ kind: 'pool', poolId: 'deepseek', fromWave: 2 }], lastReceipt: {} as never } })
    const now = Date.now()
    // Wave 1 is still admitted; wave 2 is not, and discovery waits instead of closing.
    expect(discoveryAdmissionAllowed(value, capped(1), 'deepseek', [], now)).toBe(true)
    expect(discoveryAdmissionAllowed(value, capped(2), 'deepseek', [], now)).toBe(false)
    expect(discoveryClosureDecision(value, capped(2), [], now)).toBeNull()
    // A fork that lowers the pool's waves to 2 closes it.
    expect(discoveryClosureDecision(definition({ deepseek: 2 }), capped(2), [], now)).toMatchObject({ reason: 'safety-ceiling-reached' })
  })
})
