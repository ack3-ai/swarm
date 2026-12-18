import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { DiscoverySchedulerState, ExperimentDefinition, RunState } from '../src/contracts.js'
import { discoveryAdmissionAllowed } from '../src/discovery-policy.js'
import { createAudit0RunPolicy, runNextWave } from '../src/runner.js'
import { validateReleasePackage } from '../src/validation.js'
import { createControlledMachine } from './support/controlled-machine.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore, runExperiment } from './support/memory-runner.js'
import { restoreSelected } from './support/selected-snapshots.js'

// Feature: modelPools[].waitFor — every pool runs wave 0; a waiting pool's next wave starts once another pool has
// finished N waves, with everything accepted so far.
type Pools = Partial<Record<'luna' | 'deepseek', Record<string, unknown>>>
function manifest(pools: Pools, maxDiscoveryWaves = 4): any {
  const value: any = structuredClone(document)
  value.id = 'pool-wait'
  value.maxDiscoveryWaves = maxDiscoveryWaves
  value.stopOnSaturation = false
  value.modelPools = value.modelPools.map((pool: any) => ({ ...pool, agents: pool.id === 'luna' ? 2 : 1, ...(pools[pool.id as keyof Pools] ?? {}) }))
  Object.assign(value.limits, { maxModelCalls: 10_000, maxInputTokens: 100_000_000, maxOutputTokens: 100_000_000, maxCostUsd: 10_000 })
  return value
}
const definition = (pools: Pools, max = 4) => compile(manifest(pools, max), prompts).definition
const discovery = (value: ExperimentDefinition) => value.stages.find(stage => stage.kind === 'discovery')!
// Luna runs wave 0 with DeepSeek, then waits until DeepSeek has finished 3 waves.
const lunaWaits: Pools = { luna: { waitFor: { pool: 'deepseek', waves: 3 } } }

describe('pool waits', () => {
  it('seals only the rule: the waves and tasks are unchanged', () => {
    const value = definition(lunaWaits)
    expect(value.poolWaits).toEqual([{ poolId: 'luna', afterWave: 0, waitForPool: 'deepseek', waves: 3 }])
    expect(value.stages).toEqual(definition({}).stages)
    expect(definition({}).poolWaits).toBeUndefined()
    expect(definition({ luna: { waitFor: { pool: 'deepseek', waves: 2, afterWave: 1 } } }).poolWaits)
      .toEqual([{ poolId: 'luna', afterWave: 1, waitForPool: 'deepseek', waves: 2 }])
  })

  it.each([
    [{ luna: { waitFor: { pool: 'luna', waves: 2 } } }, 'must name another pool'],
    [{ luna: { waitFor: { pool: 'kimi', waves: 2 } } }, 'must name another pool'],
    [{ luna: { waitFor: { pool: 'deepseek', waves: 5 } } }, "waves must be a whole number from 1 to deepseek's waves (4)"],
    [{ luna: { waitFor: { pool: 'deepseek', waves: 3 } }, deepseek: { waves: 2 } }, "deepseek's waves (2)"],
    [{ luna: { waitFor: { pool: 'deepseek', waves: 2, afterWave: 3 } } }, 'afterWave must be a wave this pool runs before its last (0 to 2)'],
    [{ luna: { waitFor: { pool: 'deepseek', waves: 2, until: 3 } } }, 'must be an object with pool, waves and optional afterWave'],
    [{ luna: { waitFor: { pool: 'deepseek', waves: 2 } }, deepseek: { waitFor: { pool: 'luna', waves: 2 } } }, 'a waited-for pool cannot wait'],
  ])('rejects %j', (pools, message) => {
    expect(() => definition(pools as Pools)).toThrow(message)
  })

  it('refuses a sealed wait chain', () => {
    const body = structuredClone(compile(manifest(lunaWaits), prompts))
    body.definition.poolWaits = [...body.definition.poolWaits!, { poolId: 'deepseek', afterWave: 0, waitForPool: 'luna', waves: 1 }]
    expect(() => validateReleasePackage(body)).toThrow('a waited-for pool cannot wait itself')
  })

  it('holds only the waiting wave, until the other pool has its waves or cannot run more', async () => {
    const value = definition(lunaWaits)
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'pool-wait-gate', new Date().toISOString())
    await runNextWave({ definition: value, machine, provider: new DeterministicAuditProvider(), artifactStore: new MemoryArtifactStore() })
    const at = (luna: number, deepseek: number, extra: Partial<DiscoverySchedulerState['pools'][number]> = {}): RunState => ({ ...machine.view(),
      discoveryScheduler: { stageId: discovery(value).id, materialEpoch: 0, admissions: [], pools: [
        { poolId: 'deepseek', nextWaveIndex: deepseek, quietCohorts: 0, quietEpoch: 0, parked: false, ...extra },
        { poolId: 'luna', nextWaveIndex: luna, quietCohorts: 0, quietEpoch: 0, parked: false },
      ] } })
    const now = Date.now(), allowed = (state: RunState) => discoveryAdmissionAllowed(value, state, 'luna', [], now)
    expect(allowed(at(0, 0))).toBe(true)
    expect(allowed(at(1, 2))).toBe(false)
    expect(allowed(at(1, 3))).toBe(true)
    expect(allowed(at(1, 1, { parked: true }))).toBe(true)
    expect(allowed({ ...at(1, 1), controls: { revision: 1, pauses: [{ kind: 'pool', poolId: 'deepseek', fromWave: 1 }], lastReceipt: {} as never } })).toBe(true)
    expect(discoveryAdmissionAllowed(value, at(1, 1), 'luna', [{ provider: 'synthetic', effectiveFromWave: 1, reason: 'provider-credit',
      sourceTaskId: 'x', poolId: 'deepseek', sealedAt: new Date().toISOString() }], now)).toBe(true)
    // After the waiting wave the pool runs freely again.
    expect(allowed(at(2, 1))).toBe(true)
  })

  it('runs wave 0 together, then gives the waiting pool\'s wave 1 every DeepSeek wave before it', async () => {
    const value = definition(lunaWaits)
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'pool-wait-run')
    const outcome = await runExperiment({ definition: value, machine, provider: new DeterministicAuditProvider(),
      artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy() })
    expect(outcome.state.status).toBe('completed')
    const research = (prefix: string, waveIds: readonly string[]) => outcome.state.artifacts.filter(artifact => artifact.stageId === 'discovery'
      && artifact.status === 'accepted' && artifact.protocol.research !== undefined && artifact.taskId.startsWith(prefix)
      && waveIds.includes(artifact.waveId)).map(artifact => artifact.id)
    const lunaWave1 = outcome.state.waveReceipts.find(receipt => receipt.poolId === 'luna' && receipt.waveId === 'wave-1')!
    const inputs = lunaWave1.inputArtifacts!.map(reference => reference.id)
    expect(research('additive-', ['wave-0', 'wave-1', 'wave-2'])).toHaveLength(3)
    expect(inputs).toEqual(expect.arrayContaining([...research('additive-', ['wave-0', 'wave-1', 'wave-2']), ...research('core-', ['wave-0'])]))
    expect(outcome.state.stageEndReceipts.find(receipt => receipt.from === 'discovery')).toMatchObject({ reason: 'safety-ceiling-reached' })
    await expect(restoreSelected(machine)).resolves.toBeDefined()
  })
})
