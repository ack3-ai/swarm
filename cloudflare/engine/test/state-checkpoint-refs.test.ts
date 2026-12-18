import { afterEach, expect, it, vi } from 'vitest'
import { canonicalJson, sha256 } from '../src/canonical.js'
import { canonicalJsonBytes } from '../src/canonical-bytes.js'
import { CloudflareRunStore, STATE_FORMAT_CHECKPOINT_REFS, StateTooLargeError } from '../src/cloudflare-storage.js'
import type { RunState } from '../src/contracts.js'
import { RunMachine } from '../src/machine.js'
import { runStateKey as stateKey } from '../src/run-state-pointer.js'
import { createAudit0RunPolicy } from '../src/runner.js'
import { audit0Definition } from './support/audit0-config.js'
import { createControlledMachine } from './support/controlled-machine.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { memoryR2 } from './support/memory-r2.js'
import { MemoryArtifactStore, runExperiment } from './support/memory-runner.js'

afterEach(() => vi.restoreAllMocks())

async function finishedState(): Promise<RunState> {
  const machine = await createControlledMachine(audit0Definition, 'd'.repeat(64), 'checkpoint-refs')
  await runExperiment({ definition: audit0Definition, machine, provider: new DeterministicAuditProvider(),
    artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy() })
  const state = machine.view()
  expect(state.checkpoints.length).toBeGreaterThan(0)
  return state
}

function store(options = {}) {
  const r2 = memoryR2()
  return { r2, store: new CloudflareRunStore(r2.bucket, r2.bucket, {} as D1Database, options) as any }
}

const read = (target: any, state: RunState, digest?: string) => target.readStateObject(state.runId,
  { state_key: stateKey(state.runId, state.stateGeneration, digest ?? ''), state_generation: state.stateGeneration }, digest)

it('stores checkpoint bodies once by digest and rebuilds exactly the hashed state', async () => {
  const state = await finishedState()
  const { r2, store: target } = store()
  const { key, digest } = await target.archiveState(state)
  expect(digest).toBe(await sha256(state))
  expect(key).toBe(stateKey(state.runId, state.stateGeneration, digest))
  const stored = r2.objects.get(key)!
  expect(stored.customMetadata).toMatchObject({ stateFormat: STATE_FORMAT_CHECKPOINT_REFS, logicalSha256: digest })
  const references = JSON.parse(stored.content).checkpoints
  expect(references).toEqual(state.checkpoints.map(checkpoint => ({ digest: checkpoint.digest, stored: 'r2' })))
  expect(stored.content.length).toBeLessThan(canonicalJson(state).length)
  for (const checkpoint of state.checkpoints) expect(r2.objects.has(`checkpoints/sha256/${checkpoint.digest}.json`)).toBe(true)
  const loaded = await read(target, state, digest)
  expect(canonicalJson(loaded)).toBe(canonicalJson(state))
  // Writing the same state again reuses the stored object.
  await expect(target.archiveState(state)).resolves.toEqual({ key, digest })
})

it('still loads a state stored with its checkpoints embedded, and accepts it as the same state on rewrite', async () => {
  const state = await finishedState()
  const { r2, store: target } = store()
  const { bytes, digest } = canonicalJsonBytes(state)
  const key = stateKey(state.runId, state.stateGeneration, digest)
  await r2.r2.put(key, bytes, { customMetadata: { status: state.status, experiment: state.experimentId, objectSha256: digest,
    generation: String(state.stateGeneration) }, sha256: digest })
  expect(canonicalJson(await read(target, state, digest))).toBe(canonicalJson(state))
  await expect(target.archiveState(state)).resolves.toEqual({ key, digest })
})

it('refuses a state whose checkpoint body was changed or removed', async () => {
  const state = await finishedState()
  const { r2, store: target } = store()
  const { digest } = await target.archiveState(state)
  const checkpointKey = `checkpoints/sha256/${state.checkpoints[0]!.digest}.json`
  const original = r2.objects.get(checkpointKey)!
  r2.objects.set(checkpointKey, { ...original, content: original.content.replace('"stageIndex":', '"stageIndex": ') })
  await expect(read(target, state, digest)).rejects.toThrow('checkpoint is missing or differs')
  r2.objects.delete(checkpointKey)
  await expect(read(target, state, digest)).rejects.toThrow('checkpoint is missing or differs')
})

it('keeps a 40 MB state small in storage, and the coordinator limit counts the full size', async () => {
  const base = await finishedState()
  // Grow every checkpoint the way long audits do: each holds a full copy of the accepted work.
  const padding = 'x'.repeat(1_000_000)
  const checkpoints = await Promise.all(Array.from({ length: 40 }, async (_, index) => {
    const source = base.checkpoints[index % base.checkpoints.length]!
    const body = { ...source.body, sealedAt: `${source.body.sealedAt}`, padding: `${index}${padding}` } as typeof source.body
    return { digest: await sha256(body), body }
  }))
  const big = { ...base, checkpoints } as RunState
  vi.spyOn(RunMachine, 'assertProducedState').mockImplementation(() => {})
  const { r2, store: target } = store()
  const { key, digest } = await target.archiveState(big)
  const stored = r2.objects.get(key)!
  expect(Number(stored.customMetadata.logicalBytes)).toBeGreaterThan(40_000_000)
  expect(stored.content.length).toBeLessThan(1_000_000)
  expect(canonicalJson(await read(target, big, digest))).toBe(canonicalJson(big))
  // The guard measures the full state the read would build, not the small stored object.
  const index = { prepare: () => ({ bind: () => ({ first: async () => ({ state_key: key, state_generation: big.stateGeneration }) }) }),
    batch: async () => [] } as unknown as D1Database
  const coordinator = new CloudflareRunStore(r2.bucket, r2.bucket, index, { maxStateBytes: 24 * 1024 * 1024 }) as any
  await expect(read(coordinator, big, digest)).rejects.toBeInstanceOf(StateTooLargeError)
  // Control commands read it without its checkpoints: well under the limit, with the full state's digest.
  const summary = await coordinator.getStateSummaryIfPresent(big.runId)
  expect(summary.digest).toBe(digest)
  expect(summary.state).not.toHaveProperty('checkpoints')
  expect(summary.state.status).toBe(big.status)
})
