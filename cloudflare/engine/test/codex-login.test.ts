import { afterEach, expect, it, vi } from 'vitest'
import { codexLoginAgeDays, codexLoginFacts, codexLoginMismatch, sameCodexIdentity } from '../src/codex-login.js'
import { memoryR2 } from './support/memory-r2.js'
import { codexLoginRotationKey, SandboxAgentProvider } from '../src/sandbox-provider.js'

afterEach(() => vi.restoreAllMocks())

const account = '11111111-2222-3333-4444-555555555555'
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
const login = (options: { account?: string, email?: string, refresh?: string, lastRefresh?: string, user?: string } = {}) => JSON.stringify({
  tokens: {
    account_id: options.account ?? account,
    id_token: jwt({ email: options.email ?? 'swarm@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: options.account ?? account } }),
    access_token: jwt({ exp: 2_000_000_000, 'https://api.openai.com/auth': { chatgpt_account_id: options.account ?? account,
      chatgpt_user_id: options.user ?? 'user-1' } }),
    refresh_token: options.refresh ?? 'rt-1',
  },
  last_refresh: options.lastRefresh ?? '2026-11-20T10:00:00Z',
})

it('reads who a login belongs to and when it was refreshed, keeping only a digest of the refresh token', async () => {
  const facts = (await codexLoginFacts(login()))!
  expect(facts).toMatchObject({ accountId: account, accountConsistent: true, email: 'swarm@example.com', userId: 'user-1',
    lastRefresh: '2026-11-20T10:00:00.000Z', accessExpiresAt: '2033-05-18T03:33:20.000Z' })
  expect(facts.refreshDigest).toMatch(/^[0-9a-f]{64}$/)
  expect(JSON.stringify(facts)).not.toContain('rt-1')
  expect(await codexLoginFacts('not json')).toBeNull()
  expect(await codexLoginFacts('{"OPENAI_API_KEY":"x"}')).toBeNull()
  expect(codexLoginAgeDays(facts, Date.parse('2026-11-28T10:00:00Z'))).toBe(8)
})

it('flags only a definite workspace mismatch, and compares identities without absent claims counting', async () => {
  const facts = (await codexLoginFacts(login()))!
  expect(codexLoginMismatch(facts, account)).toBeNull()
  expect(codexLoginMismatch(facts, account.toUpperCase())).toBeNull()
  expect(codexLoginMismatch(facts, '99999999-2222-3333-4444-555555555555')).toContain('another ChatGPT workspace')
  expect(codexLoginMismatch(facts, undefined)).toBeNull()
  expect(codexLoginMismatch(facts, 'workspace')).toBeNull()
  const other = (await codexLoginFacts(login({ email: 'someone@example.com' })))!
  expect(sameCodexIdentity(facts, other)).toBe(false)
  expect(sameCodexIdentity(facts, (await codexLoginFacts(login({ refresh: 'rt-2' })))!)).toBe(true)
})

function codexProvider(stored: string) {
  const r2 = memoryR2()
  const provider = new SandboxAgentProvider({ ARTIFACTS: r2.bucket, PACKAGES: r2.bucket, INDEX: {},
    ACK3_CODEX_AUTH_JSON: stored, ACK3_CODEX_WORKSPACE_ID: account } as any) as any
  return { provider, r2 }
}
const request = { runId: 'run-1', attempt: 1, task: { id: 'pool-codex-wave-0-research-1', backend: 'codex', promptKind: 'research' } }
const sandboxWith = (content: string | null) => ({
  exists: vi.fn(async () => ({ success: true, exists: content !== null })),
  readFile: vi.fn(async () => ({ success: true, path: '/codex-home/auth.json', content: content ?? '' })),
})

it('records an in-container refresh of the stored login with times and digests only', async () => {
  const { provider, r2 } = codexProvider(login())
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await provider.observeCodexLoginRotation(sandboxWith(login()), request)
  expect(r2.objects.size).toBe(0)
  await provider.observeCodexLoginRotation(sandboxWith(login({ refresh: 'rt-2', lastRefresh: '2026-11-30T09:00:00Z' })), request)
  const record = JSON.parse(r2.objects.get(codexLoginRotationKey('ACK3_CODEX_AUTH_JSON'))!.content)
  expect(record).toMatchObject({ source: 'ACK3_CODEX_AUTH_JSON', runId: 'run-1', sameIdentity: true,
    storedLastRefresh: '2026-11-20T10:00:00.000Z', containerLastRefresh: '2026-11-30T09:00:00.000Z' })
  expect(JSON.stringify(record)).not.toContain('rt-2')
  expect(log.mock.calls.map(call => String(call[0])).join('\n')).not.toContain('rt-2')
  // A missing file or a read failure never fails the task.
  await provider.observeCodexLoginRotation(sandboxWith(null), request)
  const broken = sandboxWith(login()); broken.readFile.mockRejectedValueOnce(new Error('gone'))
  await expect(provider.observeCodexLoginRotation(broken, request)).resolves.toBeUndefined()
})

it('refuses to install a default login for another workspace and warns when Codex will refresh it on start', async () => {
  const { provider } = codexProvider(login())
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await expect(provider.checkCodexLogin(request, login({ account: '99999999-2222-3333-4444-555555555555' })))
    .rejects.toMatchObject({ category: 'invalid-configuration' })
  await provider.checkCodexLogin(request, login({ lastRefresh: '2026-01-01T00:00:00Z' }))
  expect(log.mock.calls.some(call => String(call[0]).includes('codex-login-stale'))).toBe(true)
  // An explicitly selected account is checked against its own workspace only.
  await expect(provider.checkCodexLogin({ ...request, task: { ...request.task, credentialSource: 'CODEX_OTHER_AUTH_JSON' } },
    login({ account: '99999999-2222-3333-4444-555555555555' }))).resolves.toBeUndefined()
})
