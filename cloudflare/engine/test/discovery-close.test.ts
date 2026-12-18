import { describe, expect, it } from 'vitest'
import manifest from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { createControlledMachine } from './support/controlled-machine.js'
import { compileExperimentConfig } from './support/compile-config.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore } from './support/memory-runner.js'
import { restoreSelected } from './support/selected-snapshots.js'
import { sha256 } from '../src/canonical.js'
import { discoveryAdmissionAllowed } from '../src/discovery-policy.js'
import { sealReleasePackage } from '../src/release.js'
import { parseRunCommand } from '../src/run-commands.js'
import { RunCommandRejected } from '../src/run-commands.js'
import { AgentExecutionPending } from '../src/run-errors.js'
import { advanceExperimentOneWave } from '../src/runner.js'
import type { RunMachine } from '../src/machine.js'

// Item 14: the operator's "close discovery" command, and discoveryLimitAction "hold".
async function prepare(id: string, fields: Record<string, unknown> = {}) {
  const release = await sealReleasePackage(compileExperimentConfig({ ...structuredClone(manifest), id: 'discovery-close',
    maxDiscoveryWaves: 2, stopOnSaturation: false, ...fields }))
  const machine = await createControlledMachine(release.body.definition, release.digest, id, undefined, undefined,
    { auditId: id, executionId: id, epoch: 0, runtimeDigest: await sha256(null) })
  const store = new MemoryArtifactStore(), provider = new DeterministicAuditProvider()
  await advanceExperimentOneWave({ machine, definition: machine.definition, artifactStore: store, provider })
  return { machine, store, provider }
}

async function apply(machine: RunMachine, revision: number, command: Record<string, unknown>) {
  const parsed = parseRunCommand({ expectedRevision: revision - 1, reason: 'operator decision', ...command })
  const now = new Date().toISOString()
  return machine.applyAdmissionControl({ auditId: machine.view().rootRunId, revision, version: 2,
    command: parsed, commandDigest: await sha256(parsed), status: 'applying', acceptedAt: now, updatedAt: now })
}
const closeDiscovery = { id: 'close-1', action: 'close', scope: { kind: 'stage', stageId: 'discovery' } }
const discoveryEnd = (machine: RunMachine) => machine.view().stageEndReceipts.find(receipt => receipt.from === 'discovery')

/** Advance until discovery ends or nothing changes, at most `limit` steps. */
async function advance(f: Awaited<ReturnType<typeof prepare>>, limit = 12) {
  for (let step = 0; step < limit && discoveryEnd(f.machine) === undefined; step++) {
    const before = f.machine.view()
    await advanceExperimentOneWave({ machine: f.machine, definition: f.machine.definition, artifactStore: f.store, provider: f.provider })
    if (f.machine.view() === before) break
  }
}

describe('close discovery', () => {
  it('parses only with a stage scope', () => {
    expect(parseRunCommand({ ...closeDiscovery, expectedRevision: 0, reason: 'enough' })).toMatchObject({ action: 'close' })
    expect(() => parseRunCommand({ ...closeDiscovery, scope: { kind: 'audit' }, expectedRevision: 0, reason: 'enough' }))
      .toThrow('close takes the discovery stage')
  })

  it('lets admitted work finish, starts nothing new, then ends discovery as operator-closed', async () => {
    const f = await prepare('close-running')
    // Wave 0 is admitted and still running.
    await advanceExperimentOneWave({ machine: f.machine, definition: f.machine.definition, artifactStore: f.store,
      provider: { async run(request) { throw new AgentExecutionPending(request.task.id) } } })
    expect(f.machine.view().discoveryScheduler!.admissions.length).toBeGreaterThan(0)
    await apply(f.machine, 1, closeDiscovery)
    expect(f.machine.view().controls!.discoveryClose).toEqual({ stageId: 'discovery', commandId: 'close-1', revision: 1 })
    for (const pool of ['luna', 'deepseek']) expect(discoveryAdmissionAllowed(f.machine.definition, f.machine.view(), pool, [], Date.now())).toBe(false)
    // A second close is refused, and a later pause keeps the close.
    await expect(apply(f.machine, 2, { ...closeDiscovery, id: 'close-2' })).rejects.toThrow(RunCommandRejected)
    await apply(f.machine, 2, { id: 'pause-1', action: 'pause', scope: { kind: 'pool', poolId: 'luna' } })
    expect(f.machine.view().controls!.discoveryClose?.commandId).toBe('close-1')
    await advance(f)
    expect(discoveryEnd(f.machine)).toMatchObject({ reason: 'operator-closed',
      evidence: { commandId: 'close-1', controlRevision: 1 } })
    const discoveryWaves = new Set(f.machine.view().waveReceipts.filter(receipt => receipt.stageId === 'discovery').map(receipt => receipt.waveId))
    expect([...discoveryWaves]).toEqual(['wave-0'])
    // Historical verification recomputes the same decision.
    await expect(restoreSelected(f.machine)).resolves.toBeDefined()
    // After discovery, close is refused.
    await expect(apply(f.machine, 3, { ...closeDiscovery, id: 'close-3' })).rejects.toThrow('not running')
  })

  it('refuses to close a stage other than discovery', async () => {
    const f = await prepare('close-other-stage')
    await expect(apply(f.machine, 1, { ...closeDiscovery, scope: { kind: 'stage', stageId: 'synthesis' } }))
      .rejects.toThrow('discovery stage only')
  })
})

describe('discoveryLimitAction "hold"', () => {
  it('is sealed only as hold, so other releases keep their digest', () => {
    const plain = compileExperimentConfig({ ...structuredClone(manifest), id: 'discovery-close' })
    expect(compileExperimentConfig({ ...structuredClone(manifest), id: 'discovery-close', discoveryLimitAction: 'close' })).toEqual(plain)
    expect(plain.definition.discoveryLimitAction).toBeUndefined()
    expect(compileExperimentConfig({ ...structuredClone(manifest), id: 'discovery-close', discoveryLimitAction: 'hold' })
      .definition.discoveryLimitAction).toBe('hold')
    expect(() => compileExperimentConfig({ ...structuredClone(manifest), id: 'discovery-close', discoveryLimitAction: 'wait' }))
      .toThrow('discoveryLimitAction must be')
  })

  it('waits at the wave limit without model calls until the operator closes discovery', async () => {
    const f = await prepare('hold-at-ceiling', { discoveryLimitAction: 'hold' })
    await advance(f)
    expect(discoveryEnd(f.machine)).toBeUndefined()
    expect(f.machine.view().phase).toBe('discovery')
    expect(f.machine.view().discoveryScheduler!.pools.every(pool => pool.nextWaveIndex === 2)).toBe(true)
    const calls = f.machine.view().budget.modelCalls
    await advance(f, 2)
    expect(f.machine.view().budget.modelCalls).toBe(calls)
    await apply(f.machine, 1, closeDiscovery)
    await advance(f)
    expect(discoveryEnd(f.machine)).toMatchObject({ reason: 'operator-closed',
      evidence: { pools: [{ poolId: 'deepseek', completedWaves: 2 }, { poolId: 'luna', completedWaves: 2 }] } })
    await expect(restoreSelected(f.machine)).resolves.toBeDefined()
  })

  it('still closes by itself without hold', async () => {
    const f = await prepare('close-at-ceiling')
    await advance(f)
    expect(discoveryEnd(f.machine)).toMatchObject({ reason: 'safety-ceiling-reached' })
  })
})
