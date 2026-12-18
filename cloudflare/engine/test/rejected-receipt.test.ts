import { expect, it, vi } from 'vitest'
import { explainAgentExecutionReceipt } from '../src/agent-execution-receipt.js'
import { AgentAttemptFailure, PermanentRunFailure } from '../src/run-errors.js'
import { rejectedReceiptUsage, SandboxAgentProvider } from '../src/sandbox-provider.js'

vi.mock('../src/agent-sandbox-client.js', () => ({ getAgentSandbox: vi.fn() }))

// One bad receipt used to fail the whole audit: now it fails only its attempt.
const digest = 'a'.repeat(64)
const valid = { requestDigest: digest, exitCode: 0, actorId: 'actor', files: {}, inputTokens: 10, outputTokens: 2, costUsd: 0.5, stderr: '' }

function request(providerClass: 'additive' | 'deterministic' = 'additive') {
  return {
    runId: 'receipt-run', experimentId: 'receipt-run', releaseDigest: 'release', prompt: 'synthetic', promptDigest: 'prompt',
    attempt: 2, freshContext: false, continuationMode: 'new', sessionId: null,
    task: { id: 'pool-ds-4-wave-7-research-1', workspaceKey: 'lane-1', providerClass, promptKind: 'research',
      model: 'synthetic', output: { requiredFiles: [] } },
    stage: { id: 'discovery' }, wave: { id: 'wave-7' },
  }
}

async function observe(content: string, providerClass: 'additive' | 'deterministic' = 'additive') {
  const provider = new SandboxAgentProvider({ ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any) as any
  Object.assign(provider, { executionReceipts: { get: async () => null } })
  const commands: string[] = []
  const sandbox = {
    exists: vi.fn(async (path: string) => ({ exists: path.endsWith('agent-result.json') })),
    readFile: vi.fn(async () => ({ content })),
    exec: vi.fn(async (command: string) => { commands.push(command); return { success: true, stdout: '', stderr: '' } }),
    mkdir: vi.fn(async () => {}),
  }
  const result = provider.runInSandbox(sandbox as any, request(providerClass) as any)
  return { result, commands }
}

it('says why a receipt was rejected, by field and size, never by content', () => {
  expect(explainAgentExecutionReceipt('{"requestDigest":', digest)).toBe('not valid JSON (17 bytes)')
  expect(explainAgentExecutionReceipt('[]', digest)).toBe('not a JSON object (2 bytes)')
  expect(explainAgentExecutionReceipt(JSON.stringify({ ...valid, costUsd: 'x', stderr: 7 }), digest))
    .toMatch(/^invalid costUsd, stderr \(\d+ bytes\)$/)
  expect(explainAgentExecutionReceipt(JSON.stringify({ ...valid, requestDigest: 'b'.repeat(64) }), digest))
    .toMatch(/^belongs to another request/)
  expect(explainAgentExecutionReceipt(JSON.stringify({ ...valid, stderr: 'sk-secret' }), digest)).not.toContain('sk-secret')
})

it('fails only the attempt for a model task and moves the receipt aside so the retry cannot read it', async () => {
  const { result, commands } = await observe(JSON.stringify({ ...valid, files: [] }))
  await expect(result).rejects.toBeInstanceOf(AgentAttemptFailure)
  await expect(result).rejects.toThrow("the agent runner's receipt was rejected (invalid files")
  await expect(result).rejects.toMatchObject({ usage: { modelCalls: 1, inputTokens: 10, outputTokens: 2, costUsd: 0.5 },
    includeDiagnosticsInRepair: false })
  expect(commands.some(command => command.includes('mv -f -- /workspace/private/agent-result.json')
    && command.includes(`agent-result.rejected-`))).toBe(true)
})

it('still stops the run for a deterministic task', async () => {
  const { result } = await observe('not json', 'deterministic')
  await expect(result).rejects.toBeInstanceOf(PermanentRunFailure)
  await expect(result).rejects.toThrow('failed integrity validation: not valid JSON')
})

it('counts only plain numbers from a rejected receipt', () => {
  expect(rejectedReceiptUsage('oops')).toEqual({ modelCalls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 })
  expect(rejectedReceiptUsage(JSON.stringify({ inputTokens: -1, outputTokens: 3, costUsd: Infinity })))
    .toEqual({ modelCalls: 1, inputTokens: 0, outputTokens: 3, costUsd: 0 })
})
