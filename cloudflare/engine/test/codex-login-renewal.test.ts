import { afterEach, expect, it, vi } from 'vitest'
import { CODEX_CLIENT_ID, CODEX_TOKEN_URL, CodexLoginKeeper, codexLoginKey, withoutRefreshToken } from '../src/codex-login-renewal.js'
import { SandboxAgentProvider } from '../src/sandbox-provider.js'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

const account = '11111111-2222-3333-4444-555555555555'
const day = 86_400_000
const now = Date.parse('2026-12-01T12:00:00Z')
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
const tokens = (tag: string, expiresAt = now + 10 * day, accountId = account) => ({
  id_token: jwt({ email: 'swarm@example.com', tag, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
  access_token: jwt({ exp: Math.floor(expiresAt / 1000), tag, 'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_user_id: 'user-1' } }),
})
const login = (refresh: string, lastRefresh: number, extra: object = {}) => JSON.stringify({
  OPENAI_API_KEY: null, tokens: { ...tokens('old'), refresh_token: refresh, account_id: account }, last_refresh: new Date(lastRefresh).toISOString(), ...extra })
const key = Buffer.alloc(32, 7).toString('base64')

/** R2 with etags and conditional puts, as the keeper uses it. */
function etagR2() {
  const objects = new Map<string, { body: string, etag: string }>()
  let version = 0
  const bucket = {
    get: async (name: string) => {
      const object = objects.get(name)
      return object === undefined ? null : { etag: object.etag, text: async () => object.body }
    },
    put: async (name: string, body: string, options: { onlyIf?: { etagDoesNotMatch?: string, etagMatches?: string } } = {}) => {
      const existing = objects.get(name)
      if (options.onlyIf?.etagDoesNotMatch === '*' && existing !== undefined) return null
      if (options.onlyIf?.etagMatches !== undefined && existing?.etag !== options.onlyIf.etagMatches) return null
      objects.set(name, { body, etag: `e${++version}` })
      return {}
    },
    delete: async (name: string) => { objects.delete(name) },
  }
  return { objects, bucket: bucket as unknown as R2Bucket }
}

function renewalService(reply: (form: URLSearchParams) => Response) {
  return vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe(CODEX_TOKEN_URL)
    expect(new Headers(init!.headers).get('content-type')).toBe('application/x-www-form-urlencoded')
    return reply(new URLSearchParams(String(init!.body)))
  })
}

it('gives a fresh login to containers without its refresh token and does not renew it', async () => {
  const { bucket, objects } = etagR2()
  const fetcher = renewalService(() => { throw new Error('no renewal expected') })
  const keeper = new CodexLoginKeeper(bucket, key, { fetch: fetcher as any, now: () => now })
  const seed = login('rt-seed', now - 2 * day)
  const result = await keeper.loginFor('ACK3_CODEX_AUTH_JSON', seed)
  expect(result.full).toBe(seed)
  expect(JSON.parse(result.container).tokens.refresh_token).toBe('')
  expect(JSON.parse(result.container).tokens.access_token).toBe(JSON.parse(seed).tokens.access_token)
  expect(fetcher).not.toHaveBeenCalled()
  expect(objects.size).toBe(0)
})

it('renews an old login once, stores it encrypted, and serves the renewed one afterwards', async () => {
  const { bucket, objects } = etagR2()
  const log = vi.fn()
  const fetcher = renewalService(form => {
    expect(Object.fromEntries(form)).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt-seed', client_id: CODEX_CLIENT_ID })
    return Response.json({ ...tokens('new'), refresh_token: 'rt-2' })
  })
  const keeper = new CodexLoginKeeper(bucket, key, { fetch: fetcher as any, now: () => now, log })
  const seed = login('rt-seed', now - 7 * day)
  const first = await keeper.loginFor('ACK3_CODEX_AUTH_JSON', seed, account)
  const renewed = JSON.parse(first.full)
  expect(renewed.tokens.refresh_token).toBe('rt-2')
  expect(renewed.last_refresh).toBe(new Date(now).toISOString())
  expect(renewed.tokens.account_id).toBe(account)
  expect(JSON.parse(first.container).tokens.refresh_token).toBe('')
  const stored = objects.get(codexLoginKey('ACK3_CODEX_AUTH_JSON', 'current'))!.body
  expect(stored).not.toContain('rt-2')
  expect(stored).not.toContain(renewed.tokens.access_token)
  expect(objects.has(codexLoginKey('ACK3_CODEX_AUTH_JSON', 'renewal-lease'))).toBe(false)
  expect(log).toHaveBeenCalledWith('codex-login-renewed', expect.objectContaining({ binding: 'ACK3_CODEX_AUTH_JSON', refreshTokenReplaced: true }))
  // Another runtime (a new keeper) reads the renewed login and does not renew again.
  const second = await new CodexLoginKeeper(bucket, key, { fetch: fetcher as any, now: () => now + day }).loginFor('ACK3_CODEX_AUTH_JSON', seed, account)
  expect(second.full).toBe(first.full)
  expect(fetcher).toHaveBeenCalledOnce()
  // A newly uploaded login replaces the renewed one.
  const upload = login('rt-upload', now)
  expect((await keeper.loginFor('ACK3_CODEX_AUTH_JSON', upload, account)).full).toBe(upload)
})

it('waits for a renewal in progress elsewhere only when the current login can no longer be used', async () => {
  const { bucket } = etagR2()
  await bucket.put(codexLoginKey('ACK3_CODEX_AUTH_JSON', 'renewal-lease'), JSON.stringify({ owner: 'other', expiresAt: now + 60_000 }))
  const fetcher = renewalService(() => Response.json({ ...tokens('new'), refresh_token: 'rt-2' }))
  const keeper = new CodexLoginKeeper(bucket, key, { fetch: fetcher as any, now: () => now })
  // Six and a half days old: still usable, so it is served while the other runtime renews.
  const usable = login('rt-seed', now - 6.5 * day)
  await expect(keeper.loginFor('ACK3_CODEX_AUTH_JSON', usable)).resolves.toMatchObject({ full: usable })
  // Eight days old: Codex would renew it itself, so the launch waits and is retried.
  await expect(keeper.loginFor('ACK3_CODEX_AUTH_JSON', login('rt-seed', now - 8 * day))).rejects.toThrow('renewal is in progress')
  expect(fetcher).not.toHaveBeenCalled()
  // An expired lease is taken over.
  const later = new CodexLoginKeeper(bucket, key, { fetch: fetcher as any, now: () => now + 120_000 })
  await expect(later.loginFor('ACK3_CODEX_AUTH_JSON', login('rt-seed', now - 8 * day))).resolves.toBeDefined()
  expect(fetcher).toHaveBeenCalledOnce()
})

it('refuses a renewal for another account and reports a rejected renewal', async () => {
  const other = new CodexLoginKeeper(etagR2().bucket, key, { now: () => now,
    fetch: renewalService(() => Response.json({ ...tokens('new', now + 10 * day, '99999999-2222-3333-4444-555555555555'), refresh_token: 'x' })) as any })
  await expect(other.loginFor('ACK3_CODEX_AUTH_JSON', login('rt', now - 7 * day), account)).rejects.toThrow('names another account')
  const log = vi.fn()
  const rejected = new CodexLoginKeeper(etagR2().bucket, key, { now: () => now, log,
    fetch: renewalService(() => new Response('{"error":"refresh_token_reused"}', { status: 401 })) as any })
  // Still usable: served as it is, and the failure is logged.
  const usable = login('rt', now - 6.5 * day)
  await expect(rejected.loginFor('ACK3_CODEX_AUTH_JSON', usable)).resolves.toMatchObject({ full: usable })
  expect(log).toHaveBeenCalledWith('codex-login-renewal-failed', { binding: 'ACK3_CODEX_AUTH_JSON', status: 401 })
  await expect(rejected.loginFor('ACK3_CODEX_AUTH_JSON', login('rt', now - 9 * day)))
    .rejects.toMatchObject({ category: 'missing-credentials', message: expect.stringContaining('log in again') })
  const offline = vi.fn(async () => { throw new Error('no network in tests') })
  await expect(new CodexLoginKeeper(etagR2().bucket, 'short', { now: () => now, fetch: offline as any }).loginFor('B', login('rt', now - 7 * day)))
    .rejects.toThrow('ACK3_CODEX_LOGIN_KEY must be 32 random bytes')
  expect(JSON.parse(withoutRefreshToken(login('rt', now))).tokens.refresh_token).toBe('')
})

it('uses the uploaded login as before when renewal is off, and needs the key when it is on', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network in tests') }))
  const seed = JSON.stringify({ tokens: { ...tokens('old', Date.now() + 10 * day), refresh_token: 'rt-seed', account_id: account },
    last_refresh: new Date().toISOString() })
  const provider = (env: object) => new SandboxAgentProvider({ ARTIFACTS: etagR2().bucket, PACKAGES: {}, INDEX: {},
    ACK3_CODEX_AUTH_JSON: seed, ACK3_CODEX_WORKSPACE_ID: account, ...env } as any) as any
  const request = { runId: 'run-1', task: { id: 't', backend: 'codex', promptKind: 'research' } }
  await expect(provider({}).codexLogin(request)).resolves.toEqual({ full: seed, container: seed, renewed: false })
  await expect(provider({ ACK3_CODEX_LOGIN_RENEWAL: 'on' }).codexLogin(request)).rejects.toThrow('ACK3_CODEX_LOGIN_KEY is missing')
  const on = await provider({ ACK3_CODEX_LOGIN_RENEWAL: 'on', ACK3_CODEX_LOGIN_KEY: key }).codexLogin(request)
  expect(on.renewed).toBe(true)
  expect(JSON.parse(on.container).tokens.refresh_token).toBe('')
})
