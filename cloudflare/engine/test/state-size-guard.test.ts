import { expect, it, vi } from 'vitest'
import { CloudflareRunStore, coordinatorStateLimitBytes, StateTooLargeError } from '../src/cloudflare-storage.js'

function stores(bytes: number) {
  const text = vi.fn(async () => '{}')
  const cancel = vi.fn(async () => {})
  const artifacts = { get: async () => ({ size: bytes, text, body: { cancel }, customMetadata: {},
    checksums: { toJSON: () => ({}) } }) } as unknown as R2Bucket
  const index = { prepare: () => ({ bind: () => ({ first: async () => ({ state_key: 'runs/big/state', state_generation: 1 }) }) }),
    batch: async () => [] } as unknown as D1Database
  return { artifacts, index, text, cancel }
}

it('refuses to load a run state over the coordinator limit without reading it', async () => {
  const f = stores(36_800_000)
  const coordinator = new CloudflareRunStore({} as R2Bucket, f.artifacts, f.index, { maxStateBytes: coordinatorStateLimitBytes })
  const refusal = coordinator.getState('big-run')
  await expect(refusal).rejects.toBeInstanceOf(StateTooLargeError)
  await expect(refusal).rejects.toThrow('run state of big-run is 35.1 MB, over the 24.0 MB the coordinator can load')
  expect(f.text).not.toHaveBeenCalled()
  expect(f.cancel).toHaveBeenCalled()
})

it('keeps loading large states where no limit is set, such as the audit Workflow', async () => {
  const f = stores(36_800_000)
  const workflow = new CloudflareRunStore({} as R2Bucket, f.artifacts, f.index)
  // The fake bytes are not a valid state; reaching the read is what matters here.
  await expect(workflow.getState('big-run')).rejects.not.toBeInstanceOf(StateTooLargeError)
  expect(f.text).toHaveBeenCalled()
})
