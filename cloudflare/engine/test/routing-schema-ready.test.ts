import { expect, it, vi } from 'vitest'
import { CloudflareRunStore } from '../src/cloudflare-storage.js'

function index(batch: () => Promise<unknown>) {
  return { prepare: (sql: string) => ({ sql }), batch: vi.fn(batch) } as unknown as D1Database & { batch: ReturnType<typeof vi.fn> }
}

it('never makes a request wait on another request\'s unsettled schema batch', async () => {
  let call = 0
  const d1 = index(() => ++call === 1 ? new Promise(() => {}) : Promise.resolve([]))
  const store = new CloudflareRunStore({} as R2Bucket, {} as R2Bucket, d1)
  // The first request ends before its batch settles (for example an aborted dashboard read).
  void store.ensureRoutingSchema()
  await expect(Promise.race([store.ensureRoutingSchema().then(() => 'ready'),
    new Promise(resolve => setTimeout(() => resolve('stuck'), 200))])).resolves.toBe('ready')
  // Once one batch finished, later requests skip it.
  await store.ensureRoutingSchema()
  expect(d1.batch).toHaveBeenCalledTimes(2)
})

it('retries the schema batch after a failure', async () => {
  let call = 0
  const d1 = index(async () => { if (++call === 1) throw new Error('D1 unavailable'); return [] })
  const store = new CloudflareRunStore({} as R2Bucket, {} as R2Bucket, d1)
  await expect(store.ensureRoutingSchema()).rejects.toThrow('D1 unavailable')
  await store.ensureRoutingSchema()
  await store.ensureRoutingSchema()
  expect(d1.batch).toHaveBeenCalledTimes(2)
})
