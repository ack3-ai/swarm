import { createControlledMachine } from './support/controlled-machine.js'
import { afterEach, expect, it } from 'vitest'
import { retryAttemptLimit } from '../src/attempt-policy.js'
import { sha256 } from '../src/canonical.js'
import type { AgentProvider, AgentRequest } from '../src/contracts.js'
import { blockedTasks } from '../src/execution-failures.js'
import { nativeWorkspaceKey } from '../src/native-workspace.js'
import { sealReleasePackage } from '../src/release.js'
import { AgentAttemptFailure, AgentExecutionPending } from '../src/run-errors.js'
import { advanceExperimentOneWave } from '../src/runner.js'
import { audit0Definition, audit0PackageBody } from './support/audit0-config.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore } from './support/memory-runner.js'
import { selectedSnapshots } from './support/selected-snapshots.js'

const selections: ReturnType<typeof selectedSnapshots>[] = []
afterEach(() => selections.splice(0).forEach(value => value.close()))

/** The first discovery wave with every task held, so one optional additive lane can be failed on purpose. */
async function fixture() {
  const release = await sealReleasePackage(audit0PackageBody), id = 'optional-lane-dropout'
  const authority = { auditId: id, executionId: id, epoch: 0, runtimeDigest: await sha256(null) }
  const machine = await createControlledMachine(audit0Definition, release.digest, id, undefined, undefined, authority)
  const base = new DeterministicAuditProvider(), artifacts = new MemoryArtifactStore(), requests: AgentRequest[] = []
  await advanceExperimentOneWave({ definition: machine.definition, machine, artifactStore: artifacts, provider: base })
  await advanceExperimentOneWave({ definition: machine.definition, machine, artifactStore: artifacts, provider: {
    async run(request) { requests.push(request); throw new AgentExecutionPending(request.task.id) },
  } })
  const lane = requests.find(request => request.task.providerClass === 'additive' && request.task.optional === true)
  if (lane === undefined) throw new Error('fixture needs an optional additive discovery lane')
  return { machine, base, artifacts, lane }
}

async function tick(f: Awaited<ReturnType<typeof fixture>>, provider: AgentProvider): Promise<void> {
  await advanceExperimentOneWave({ definition: f.machine.definition, machine: f.machine, artifactStore: f.artifacts, provider })
}

const usage = { modelCalls: 1 as const, inputTokens: 11, outputTokens: 2, costUsd: 0.01 }

it('drops an optional lane that used all its attempts instead of failing the audit', async () => {
  const f = await fixture()
  let calls = 0
  const provider: AgentProvider = { async run(request) {
    if (request.task.id !== f.lane.task.id) return f.base.run(request)
    calls++
    throw new AgentAttemptFailure('synthetic repeated agent failure', { usage })
  } }
  for (let step = 0; step < 6 && calls < retryAttemptLimit(f.lane.task); step++) await tick(f, provider)
  const state = f.machine.snapshot()
  expect(calls).toBe(retryAttemptLimit(f.lane.task))
  expect(blockedTasks(state)).toEqual([])
  expect(state.status).toBe('running')
  const record = state.artifacts.find(artifact => artifact.taskId === f.lane.task.id)
  expect(record).toMatchObject({ status: 'additive-unavailable', unavailableReason: 'repair-exhausted' })
  // The last attempt is the unavailable record, every earlier one stays a rejection.
  expect(state.rejectedAttempts.filter(value => value.taskId === f.lane.task.id)).toHaveLength(calls - 1)
  expect(state.inFlightAgentAttempts ?? []).toEqual([])
})

it('retries a platform interruption before an optional lane drops out', async () => {
  const f = await fixture()
  let calls = 0
  const interruption = () => new Error('Sandbox operation sandbox.exec was interrupted while the platform was updating the sandbox runtime')
  const provider: AgentProvider = { async run(request) {
    if (request.task.id !== f.lane.task.id) return f.base.run(request)
    calls++
    if (calls === 1) throw interruption()
    return f.base.run(request)
  } }
  for (let step = 0; step < 6 && calls < 2; step++) await tick(f, provider)
  const state = f.machine.snapshot()
  expect(calls).toBe(2)
  expect(state.artifacts.find(artifact => artifact.taskId === f.lane.task.id)).toMatchObject({ status: 'accepted' })
  expect(state.rejectedAttempts.filter(value => value.taskId === f.lane.task.id)).toHaveLength(1)

  const g = await fixture()
  let interrupted = 0
  const always: AgentProvider = { async run(request) {
    if (request.task.id !== g.lane.task.id) return g.base.run(request)
    interrupted++
    throw interruption()
  } }
  for (let step = 0; step < 6 && interrupted < retryAttemptLimit(g.lane.task); step++) await tick(g, always)
  const dropped = g.machine.snapshot()
  expect(interrupted).toBe(retryAttemptLimit(g.lane.task))
  expect(blockedTasks(dropped)).toEqual([])
  expect(dropped.artifacts.find(artifact => artifact.taskId === g.lane.task.id))
    .toMatchObject({ status: 'additive-unavailable', unavailableReason: 'platform-interruption' })
})

it('retries a start that sent no model request in a new container', async () => {
  const f = await fixture()
  let calls = 0
  const disposed: string[] = [], atRetry: string[] = []
  const provider: AgentProvider = {
    async run(request) {
      if (request.task.id !== f.lane.task.id) return f.base.run(request)
      calls++
      if (calls === 1) {
        throw new AgentAttemptFailure('sandbox additive agent failed (1; http=none; code=none); providerRequest=none',
          { usage: { modelCalls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 }, noModelRequest: true })
      }
      atRetry.push(...disposed)
      return f.base.run(request)
    },
    async disposeWorkspace(input) { disposed.push(input.workspaceKey); return { status: 'destroyed' } as never },
  }
  for (let step = 0; step < 6 && calls < 2; step++) await tick(f, provider)
  expect(calls).toBe(2)
  expect(atRetry).toContain(await nativeWorkspaceKey(f.lane.task))
  expect(f.machine.snapshot().artifacts.find(artifact => artifact.taskId === f.lane.task.id)).toMatchObject({ status: 'accepted' })
})

it('keeps the container when the failed attempt reached the model', async () => {
  const f = await fixture()
  let calls = 0
  const disposed: string[] = [], atRetry: string[] = []
  const provider: AgentProvider = {
    async run(request) {
      if (request.task.id !== f.lane.task.id) return f.base.run(request)
      calls++
      if (calls === 1) throw new AgentAttemptFailure('synthetic agent failure after model work', { usage })
      atRetry.push(...disposed)
      return f.base.run(request)
    },
    async disposeWorkspace(input) { disposed.push(input.workspaceKey); return { status: 'destroyed' } as never },
  }
  for (let step = 0; step < 6 && calls < 2; step++) await tick(f, provider)
  expect(calls).toBe(2)
  // The lane's container is released later, when its pool finishes; not before the retry.
  expect(atRetry).not.toContain(await nativeWorkspaceKey(f.lane.task))
})
