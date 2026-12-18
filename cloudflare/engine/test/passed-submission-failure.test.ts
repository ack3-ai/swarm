import { describe, expect, it } from 'vitest'
import type { AgentRequest, AgentResult } from '../src/contracts.js'
import type { AgentExecutionReceipt } from '../src/agent-execution-receipt.js'
import { agentResultFromExecutionReceipt, passedSubmissionBeforeFailure } from '../src/late-upstream-handoff.js'
import { validateAgentResult } from '../src/protocol-validation.js'
import { AgentAttemptFailure } from '../src/run-errors.js'
import { audit0Definition } from './support/audit0-config.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'

// Item 16: an agent that finished (its own `ack3-submit` passed on the final files) and then failed
// keeps its work, after the same full validation as a successful attempt.
const requestDigest = 'd'.repeat(64)
const usage = { inputTokens: 120, rawInputTokens: 120, cachedInputTokens: 30, cacheAccountingComplete: false,
  outputTokens: 50, costUsd: 0.25 }

async function sample(providerClass: 'additive' | 'core', overrides: Partial<AgentExecutionReceipt> = {}) {
  const stage = audit0Definition.stages.find(stage => stage.kind === 'discovery')!
  const wave = stage.waves[0]!
  const configured = wave.tasks.find(task => task.providerClass === providerClass)!
  const task = { ...configured, submitCheck: true as const }
  const request: AgentRequest = { experimentId: audit0Definition.id, runId: 'passed-then-failed', stage, wave, task,
    prompt: 'synthetic fixture', promptDigest: 'a'.repeat(64), visibleArtifacts: [], releaseDigest: 'b'.repeat(64),
    attempt: 1, diagnostics: [], repairFiles: {}, freshContext: true, continuationMode: 'new', sessionId: null }
  const result: AgentResult = await new DeterministicAuditProvider().run(request)
  const receipt: AgentExecutionReceipt = {
    requestDigest, exitCode: 1, actorId: result.actorId, files: { ...result.files }, ...usage,
    // A failure none of the older rescue paths covers: a client error on the last call.
    providerHttpStatus: 400, providerErrorCode: 'BAD_REQUEST', stderr: 'synthetic final-call failure',
    submitCheck: { done: true, issues: [] }, ...overrides,
  }
  return { request, result, receipt }
}

describe('a passed submission before a failure', () => {
  it.each(['additive', 'core'] as const)('keeps the finished %s work and validates it in full', async providerClass => {
    const { request, result, receipt } = await sample(providerClass)
    expect(passedSubmissionBeforeFailure(request, receipt, requestDigest)).toBe(true)
    const kept: string[] = []
    const accepted = await agentResultFromExecutionReceipt(request, receipt, requestDigest, false,
      fields => kept.push(String(fields.kept)))
    expect(accepted.status).toBe('accepted')
    expect(accepted.files).toEqual(result.files)
    expect(accepted).toMatchObject({ inputTokens: 120, outputTokens: 50, costUsd: 0.25 })
    expect(await validateAgentResult(request.task, accepted, [])).toEqual([])
    expect(kept).toEqual(['passed-submission-before-failure'])
  })

  it('keeps an optional pool\'s finished work even when the failure is exhausted credit', async () => {
    const { request, receipt } = await sample('additive', { providerHttpStatus: 402, providerErrorCode: 'insufficient_credits' })
    expect(request.task.optional).toBe(true)
    expect((await agentResultFromExecutionReceipt(request, receipt, requestDigest)).status).toBe('accepted')
  })

  it.each([
    ['the agent never finished ack3-submit', { submitCheck: { done: false, issues: [] } }],
    ['the check reported a problem', { submitCheck: { done: true, issues: ['A1 is not in the research document'] } }],
    ['there is no check report', { submitCheck: undefined }],
    ['the receipt belongs to another request', { requestDigest: 'e'.repeat(64) }],
  ] as const)('does not keep the work when %s', async (_, overrides) => {
    const { request, receipt } = await sample('additive', overrides as Partial<AgentExecutionReceipt>)
    expect(passedSubmissionBeforeFailure(request, receipt, requestDigest)).toBe(false)
    await expect(agentResultFromExecutionReceipt(request, receipt, requestDigest)).rejects.toBeInstanceOf(AgentAttemptFailure)
  })

  it('does not keep the work when the receipt carries files the task did not ask for', async () => {
    const { request, receipt } = await sample('core')
    receipt.files = { ...receipt.files, 'extra.md': 'not requested' }
    expect(passedSubmissionBeforeFailure(request, receipt, requestDigest)).toBe(false)
  })

  it('does not keep work that fails the full validation', async () => {
    const { request, receipt } = await sample('core')
    const [path] = request.task.output.requiredFiles
    receipt.files = { ...receipt.files, [path!]: '' }
    expect(passedSubmissionBeforeFailure(request, receipt, requestDigest)).toBe(true)
    await expect(agentResultFromExecutionReceipt(request, receipt, requestDigest)).rejects.toBeInstanceOf(AgentAttemptFailure)
  })

  it('leaves tasks without the submission check as before', async () => {
    const { request, receipt } = await sample('core')
    const { submitCheck: _submitCheck, ...task } = request.task
    const plain = { ...request, task }
    expect(passedSubmissionBeforeFailure(plain, receipt, requestDigest)).toBe(false)
  })
})
