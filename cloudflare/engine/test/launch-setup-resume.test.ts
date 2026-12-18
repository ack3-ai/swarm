import { expect, it, vi } from 'vitest'
import { SandboxAgentProvider } from '../src/sandbox-provider.js'

vi.mock('../src/agent-sandbox-client.js', () => ({ getAgentSandbox: vi.fn() }))
vi.mock('../src/agent-process.js', () => ({
  agentProcessId: (digest: string) => `agent-${digest.slice(0, 40)}`,
  waitForAgentProcess: async () => 1,
}))
vi.mock('../src/native-launch-authority.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/native-launch-authority.js')>(),
  reserveNativeLaunch: vi.fn(),
}))

function request() {
  return {
    runId: 'resume-run', experimentId: 'resume-run', releaseDigest: 'release',
    prompt: 'synthetic', promptDigest: 'prompt', attempt: 1, freshContext: false,
    continuationMode: 'new', sessionId: null,
    task: { id: 'verifier', workspaceKey: 'lane-1', providerClass: 'core',
      promptKind: 'verification', model: 'synthetic', output: { requiredFiles: [] } },
    stage: { id: 'verification' }, wave: { id: 'verification' },
  }
}

async function observe(files: { ready: boolean, owner: boolean }, status: string) {
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  const completeLaunchSetup = vi.fn(async () => {})
  Object.assign(provider, {
    executionReceipts: { get: async () => null, put: async () => {} },
    ensureAgentLogRequest: async () => {},
    drainAgentLogs: async () => {},
    completeLaunchSetup,
  })
  const sandbox = {
    exists: vi.fn(async (path: string) => ({
      exists: path.includes('/agent-ready-') ? files.ready : path.endsWith('/owner') ? files.owner : false,
    })),
    mkdir: vi.fn(async () => {}),
    getProcess: vi.fn(async () => ({ id: 'guard', getStatus: async () => status, getLogs: async () => ({ stdout: '', stderr: '' }) })),
    readFile: vi.fn(async () => { throw new Error('ENOENT: agent-result.json') }),
    startProcess: vi.fn(),
  }
  await provider.runInSandbox(sandbox as any, request() as any).catch(() => {})
  expect(sandbox.startProcess).not.toHaveBeenCalled()
  return completeLaunchSetup
}

it('finishes the setup of a guard that still waits for its ready marker', async () => {
  const setup = await observe({ ready: false, owner: true }, 'running')
  expect(setup).toHaveBeenCalledOnce()
  const [, , , requestDigest, processId, paths] = setup.mock.calls[0]! as unknown as [unknown, unknown, unknown, string, string, Record<string, string>]
  expect(processId).toBe(`agent-${requestDigest.slice(0, 40)}`)
  expect(paths.launchReadyPath).toBe(`/workspace/private/agent-ready-${requestDigest}`)
})

it.each([
  ['the ready marker exists', { ready: true, owner: true }, 'running'],
  ['the guard never took the fence', { ready: false, owner: false }, 'running'],
  ['the guard already exited', { ready: false, owner: true }, 'completed'],
])('leaves setup alone when %s', async (_case, files, status) => {
  expect(await observe(files, status)).not.toHaveBeenCalled()
})

it('settles the claim of a launch whose process is gone before asking for a replacement attempt', async () => {
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  const put = vi.fn(async () => {})
  const settle = vi.fn(async () => {})
  Object.assign(provider, {
    executionReceipts: {
      get: async () => null, put,
      claimStart: async () => ({ acquired: false, claimedAt: new Date(Date.now() - 60 * 60_000).toISOString() }),
    },
    runtimeEnvironment: async () => ({}),
    persistWorkspacePreparationFailure: async () => false,
    settleControlledLaunch: settle,
  })
  const sandbox = {
    exists: vi.fn(async () => ({ exists: false })),
    mkdir: vi.fn(async () => {}),
    getProcess: vi.fn(async () => null),
    exec: vi.fn(async () => ({ success: true, exitCode: 0, stdout: '', stderr: '' })),
    startProcess: vi.fn(),
  }
  await expect(provider.runInSandbox(sandbox as any, request() as any)).rejects.toThrow('lost its Sandbox process')
  expect(sandbox.startProcess).not.toHaveBeenCalled()
  expect(put).toHaveBeenCalledOnce()
  const [, digest, receipt] = put.mock.calls[0]! as unknown as [string, string, Record<string, unknown>]
  expect(receipt).toMatchObject({ requestDigest: digest, exitCode: 137, files: {}, inputTokens: 0, outputTokens: 0, costUsd: 0 })
  expect(settle).toHaveBeenCalledWith(expect.anything(), receipt, digest)
})
