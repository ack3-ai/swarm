import { expect, it, vi } from 'vitest'
import { SandboxAgentProvider } from '../src/sandbox-provider.js'
import { AgentAttemptFailure, PermanentRunFailure } from '../src/run-errors.js'
import { RunCommandConflict } from '../src/run-commands.js'
import { unsettledTaskLaunch } from '../src/execution-authority.js'
import { reserveNativeLaunch } from '../src/native-launch-authority.js'
import type { AgentExecutionReceipt } from '../src/agent-execution-receipt.js'

vi.mock('../src/agent-sandbox-client.js', () => ({ getAgentSandbox: vi.fn() }))
vi.mock('../src/agent-process.js', () => ({
  agentProcessId: (digest: string) => `agent-${digest.slice(0, 40)}`,
  waitForAgentProcess: async () => 1,
}))
vi.mock('../src/native-launch-authority.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/native-launch-authority.js')>(),
  reserveNativeLaunch: vi.fn(),
}))


function request(optional = false) {
  return {
    runId: 'exit-run', experimentId: 'exit-run', releaseDigest: 'release',
    prompt: 'synthetic', promptDigest: 'prompt', attempt: 1, freshContext: false,
    continuationMode: 'new', sessionId: null,
    task: { id: 'research-1', workspaceKey: 'lane-1', providerClass: 'core', optional,
      promptKind: 'research', model: 'synthetic', output: { requiredFiles: [] } },
    stage: { id: 'discovery' }, wave: { id: 'wave-0' },
  }
}

it('keeps a non-zero exit without a result as a receipt, so the launch settles and a retry can reserve', async () => {
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  const stored = new Map<string, AgentExecutionReceipt>()
  const put = vi.fn(async (_runId: string, digest: string, receipt: AgentExecutionReceipt) => { stored.set(digest, receipt) })
  const agentResult = vi.spyOn(provider, 'agentResult')
  Object.assign(provider, {
    executionReceipts: { get: async (_runId: string, digest: string) => stored.get(digest) ?? null, put },
    ensureAgentLogRequest: async () => {},
    drainAgentLogs: async () => {},
  })
  const sandbox = {
    exists: vi.fn(async () => ({ exists: false })),
    mkdir: vi.fn(async () => {}),
    getProcess: vi.fn(async () => ({ id: 'existing-process', getLogs: async () => ({ stdout: '', stderr: '' }) })),
    readFile: vi.fn(async () => { throw new Error('ENOENT: agent-result.json') }),
  }
  const failure = provider.runInSandbox(sandbox as any, request() as any)
  await expect(failure).rejects.toBeInstanceOf(AgentAttemptFailure)
  await expect(failure).rejects.toThrow('before writing result')
  expect(put).toHaveBeenCalledOnce()
  const [, digest, receipt] = put.mock.calls[0]!
  expect(receipt).toMatchObject({ requestDigest: digest, exitCode: 1, files: {}, inputTokens: 0,
    outputTokens: 0, costUsd: 0, costAccountingComplete: false })
  // The receipt goes through the normal path, which settles the launch claim with its digest.
  expect(agentResult).toHaveBeenCalledWith(sandbox, expect.anything(), receipt, digest, false)

  // A repeated observation of the same attempt reads the stored receipt; it does not read the sandbox again.
  sandbox.readFile.mockClear()
  await expect(provider.runInSandbox(sandbox as any, request() as any)).rejects.toBeInstanceOf(AgentAttemptFailure)
  expect(sandbox.readFile).not.toHaveBeenCalled()
  expect(put).toHaveBeenCalledOnce()
})

it('skips only an optional task whose earlier launch never settled', async () => {
  vi.mocked(reserveNativeLaunch).mockImplementation(async () => {
    throw new RunCommandConflict('operation-conflict', unsettledTaskLaunch)
  })
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  Object.assign(provider, {
    executionReceipts: { get: async () => null },
    runtimeEnvironment: async () => ({}),
  })
  const sandbox = {
    exists: vi.fn(async () => ({ exists: false })),
    mkdir: vi.fn(async () => {}),
    getProcess: vi.fn(async () => null),
    startProcess: vi.fn(),
  }
  await expect(provider.runInSandbox(sandbox as any, request(true) as any)).resolves.toMatchObject({
    status: 'additive-unavailable', unavailableReason: 'platform-interruption', modelCalls: 0,
    inputTokens: 0, outputTokens: 0, costUsd: 0,
  })
  const required = provider.runInSandbox(sandbox as any, request(false) as any)
  await expect(required).rejects.toBeInstanceOf(PermanentRunFailure)
  await expect(required).rejects.toThrow('unsettled task work')
  expect(sandbox.startProcess).not.toHaveBeenCalled()
})

it('still fails an optional task on any other authority conflict', async () => {
  vi.mocked(reserveNativeLaunch).mockImplementation(async () => {
    throw new RunCommandConflict('operation-conflict', 'native launch has no active execution authority')
  })
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  Object.assign(provider, { executionReceipts: { get: async () => null }, runtimeEnvironment: async () => ({}) })
  const sandbox = { exists: async () => ({ exists: false }), mkdir: async () => {}, getProcess: async () => null, startProcess: vi.fn() }
  await expect(provider.runInSandbox(sandbox as any, request(true) as any)).rejects.toBeInstanceOf(PermanentRunFailure)
  expect(sandbox.startProcess).not.toHaveBeenCalled()
})

it('records a failed process that left an earlier request\'s receipt as exited without a result', async () => {
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  const stored = new Map<string, AgentExecutionReceipt>()
  const put = vi.fn(async (_runId: string, digest: string, receipt: AgentExecutionReceipt) => { stored.set(digest, receipt) })
  Object.assign(provider, {
    executionReceipts: { get: async (_runId: string, digest: string) => stored.get(digest) ?? null, put },
    ensureAgentLogRequest: async () => {},
    drainAgentLogs: async () => {},
  })
  const earlier = { requestDigest: 'b'.repeat(64), exitCode: 0, actorId: 'earlier-wave', files: {}, inputTokens: 5,
    outputTokens: 1, costUsd: 0.1, stderr: '' }
  const commands: string[] = []
  const sandbox = {
    exists: vi.fn(async () => ({ exists: false })),
    mkdir: vi.fn(async () => {}),
    getProcess: vi.fn(async () => ({ id: 'existing-process', getLogs: async () => ({ stdout: '', stderr: '' }) })),
    readFile: vi.fn(async () => ({ content: JSON.stringify(earlier) })),
    exec: vi.fn(async (command: string) => { commands.push(command); return { success: true, stdout: '', stderr: '' } }),
  }
  const failure = provider.runInSandbox(sandbox as any, request() as any)
  await expect(failure).rejects.toBeInstanceOf(AgentAttemptFailure)
  await expect(failure).rejects.not.toThrow('receipt was rejected')
  expect(put).toHaveBeenCalledOnce()
  expect(put.mock.calls[0]![2]).toMatchObject({ exitCode: 1, files: {}, inputTokens: 0,
    stderr: 'sandbox agent process failed (1) before writing result' })
  expect(commands.some(command => command.includes('mv -f -- /workspace/private/agent-result.json')
    && command.includes('agent-result.stale-'))).toBe(true)
})
