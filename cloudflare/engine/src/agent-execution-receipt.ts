import { canonicalJson, sha256 } from './canonical.js'
import type { AgentRequest } from './contracts.js'
import { receiptMonitoringMetadata } from './dashboard-receipts.js'
import {
  validSubscriptionLimits, validSubscriptionSwitches, validSubscriptionWaits,
  type SubscriptionLimits, type SubscriptionSwitch, type SubscriptionWait,
} from '../container/subscription-limits.mjs'

export interface AgentExecutionReceipt {
  requestDigest: string
  exitCode: number
  actorId: string
  files: Record<string, string>
  inputTokens: number
  rawInputTokens?: number
  cachedInputTokens?: number
  cacheAccountingComplete?: boolean
  costAccountingComplete?: boolean
  outputTokens: number
  costUsd: number
  stderr: string
  providerHttpStatus?: number | null
  providerErrorCode?: string | null
  providerRequests?: readonly ProviderRequestTelemetry[]
  /** Captured by the trusted installed runner from paired native tool events. */
  nativeSearchEvidence?: NativeSearchEvidence
  subscriptionLimits?: SubscriptionLimits
  subscriptionWaits?: readonly SubscriptionWait[]
  /** Written by a runner with Claude account rotation; checked against the task by the Worker's output validation. */
  subscriptionSwitches?: readonly SubscriptionSwitch[]
  /** Checked by the Worker's output validation, not here: a malformed report is an integrity issue. */
  submitCheck?: import('./submission-check.js').SubmitCheckReport
  /** Output files in which the runner replaced a credential value, by binding name; absent when none. Checked like submitCheck. */
  outputCredentials?: readonly OutputCredential[]
  /** Present exactly when the task has an advisor: each question the agent asked with ack3-advise, in order. */
  advisorCalls?: readonly AdvisorCall[]
}

export interface AdvisorCall {
  startedAt: string
  endedAt: string
  /** answered: the model answered; failed: it did not; unavailable: every subscription was used up (not counted). */
  outcome: 'answered' | 'failed' | 'unavailable'
  /** The binding that answered (Claude account, API key or Codex login name); absent when unavailable. */
  account?: string
  inputTokens: number
  outputTokens: number
}

/** Most advisor calls one receipt may hold (the advisor allows at most 20 answers and 3 failures). */
export const ADVISOR_CALLS_MAX = 200

export function validAdvisorCalls(value: unknown): boolean {
  if (value === undefined) return true
  return Array.isArray(value) && value.length <= ADVISOR_CALLS_MAX && value.every(call => call !== null
    && typeof call === 'object' && !Array.isArray(call)
    && ['startedAt', 'endedAt'].every(key => typeof call[key] === 'string' && Number.isFinite(Date.parse(call[key])))
    && Date.parse(call.endedAt) >= Date.parse(call.startedAt)
    && ['answered', 'failed', 'unavailable'].includes(call.outcome)
    && (call.outcome === 'unavailable' ? call.account === undefined
      : typeof call.account === 'string' && /^(?:CLAUDE_[A-Z0-9_]*OAUTH_TOKEN|[A-Z][A-Z0-9_]{0,119}_(?:API_KEY|AUTH_JSON))$/.test(call.account))
    && Number.isSafeInteger(call.inputTokens) && call.inputTokens >= 0
    && Number.isSafeInteger(call.outputTokens) && call.outputTokens >= 0
    && Object.keys(call).every(key => ['startedAt', 'endedAt', 'outcome', 'account', 'inputTokens', 'outputTokens'].includes(key)))
}

export interface OutputCredential { path: string, name: string }

export interface NativeSearchEvidence {
  schemaVersion: 1
  source: 'dsh-json' | 'codex-json' | 'codex-exa' | 'claude-json'
  /** Codex CLI item completion alone also occurs for failed searches. */
  journalStatus?: 'verified' | 'missing' | 'mismatch'
  completed: readonly { callId: string, queryDigest: string, resultDigest: string, queries?: readonly string[] }[]
  failed: number
  incomplete: number
}

/** Most entries per list and count. The runner keeps the most recent searches within it (E1). */
export const NATIVE_SEARCH_EVIDENCE_MAX = 512

export function validNativeSearchEvidence(value: NativeSearchEvidence | undefined): boolean {
  if (value === undefined) return true
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  return value.schemaVersion === 1 && ['dsh-json', 'codex-json', 'codex-exa', 'claude-json'].includes(value.source)
    && (value.source === 'codex-json'
      ? ['verified', 'missing', 'mismatch'].includes(value.journalStatus ?? '')
      : value.journalStatus === undefined)
    && Array.isArray(value.completed) && value.completed.length <= NATIVE_SEARCH_EVIDENCE_MAX
    && value.completed.every(item => item !== null && typeof item === 'object' && !Array.isArray(item)
      && typeof item.callId === 'string' && /^[a-zA-Z0-9._:-]{1,200}$/.test(item.callId)
      && (item.queries === undefined || (Array.isArray(item.queries) && item.queries.length > 0
        && item.queries.length <= 16 && item.queries.every((q: unknown) => typeof q === 'string' && q.trim().length > 0 && q.length <= 4000)))
      && /^[a-f0-9]{64}$/.test(item.queryDigest) && /^[a-f0-9]{64}$/.test(item.resultDigest))
    && new Set(value.completed.map(item => item.callId)).size === value.completed.length
    && Number.isSafeInteger(value.failed) && value.failed >= 0 && value.failed <= NATIVE_SEARCH_EVIDENCE_MAX
    && Number.isSafeInteger(value.incomplete) && value.incomplete >= 0 && value.incomplete <= NATIVE_SEARCH_EVIDENCE_MAX
}

export class AgentExecutionReceiptIntegrityError extends Error {
  override name = 'AgentExecutionReceiptIntegrityError'
}

export interface ProviderRequestTelemetry {
  schemaVersion: 1
  provider: string
  model: string
  thinking: string | null
  reasoningEffort: string | null
  stream: boolean | null
  maxOutputTokens: number | null
  startedAt: string
  durationMs: number
  timeToFirstByteMs: number | null
  providerHttpStatus: number | null
  requestId: string | null
  finishReason: string | null
  inputTokens: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  costUsd: number | null
  abortedByClient: boolean
  errorCategory?: string
}

export type AgentExecutionReceiptMatch =
  | { status: 'exact', receipt: AgentExecutionReceipt }
  | { status: 'stale', receipt: AgentExecutionReceipt }
  | { status: 'invalid' }

export interface AgentExecutionStartClaim {
  acquired: boolean
  claimedAt: string
}

function optionalBoundedString(value: unknown, maxLength = 500): boolean {
  return value === null || (typeof value === 'string' && value.length <= maxLength)
}

function optionalNonNegativeNumber(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

function validProviderRequestTelemetry(value: unknown): value is ProviderRequestTelemetry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Partial<ProviderRequestTelemetry>
  return record.schemaVersion === 1
    && typeof record.provider === 'string' && record.provider.length > 0 && record.provider.length <= 100
    && typeof record.model === 'string' && record.model.length > 0 && record.model.length <= 200
    && optionalBoundedString(record.thinking, 100)
    && optionalBoundedString(record.reasoningEffort, 100)
    && (record.stream === null || typeof record.stream === 'boolean')
    && (record.maxOutputTokens === null
      || (Number.isSafeInteger(record.maxOutputTokens) && (record.maxOutputTokens ?? -1) >= 0))
    && typeof record.startedAt === 'string' && record.startedAt.length <= 100
    && Number.isFinite(Date.parse(record.startedAt))
    && typeof record.durationMs === 'number' && Number.isFinite(record.durationMs) && record.durationMs >= 0
    && optionalNonNegativeNumber(record.timeToFirstByteMs)
    && (record.providerHttpStatus === null
      || (Number.isSafeInteger(record.providerHttpStatus) && (record.providerHttpStatus ?? 0) >= 100
        && (record.providerHttpStatus ?? 600) <= 599))
    && optionalBoundedString(record.requestId)
    && optionalBoundedString(record.finishReason, 100)
    && optionalNonNegativeNumber(record.inputTokens)
    && optionalNonNegativeNumber(record.outputTokens)
    && optionalNonNegativeNumber(record.reasoningTokens)
    && optionalNonNegativeNumber(record.costUsd)
    && typeof record.abortedByClient === 'boolean'
    && (record.errorCategory === undefined || (typeof record.errorCategory === 'string' && record.errorCategory.length <= 100))
}

function receiptKey(runId: string, requestDigest: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(runId)) throw new TypeError('receipt run id is invalid')
  if (!/^[a-f0-9]{64}$/.test(requestDigest)) throw new TypeError('receipt request digest is invalid')
  return `quarantine/execution-receipts/${runId}/${requestDigest}.json`
}

function admissionKey(runId: string, requestDigest: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(runId)) throw new TypeError('receipt run id is invalid')
  if (!/^[a-f0-9]{64}$/.test(requestDigest)) throw new TypeError('receipt request digest is invalid')
  return `quarantine/execution-admissions/${runId}/${requestDigest}.json`
}

export class R2AgentExecutionReceiptStore {
  constructor(private readonly bucket: R2Bucket) {}

  /** Claims the only permitted launch of this exact paid request. */
  async claimStart(
    runId: string,
    requestDigest: string,
    claimedAt = new Date().toISOString(),
  ): Promise<AgentExecutionStartClaim> {
    if (!Number.isFinite(Date.parse(claimedAt))) throw new TypeError('agent execution admission time is invalid')
    const content = canonicalJson({ schemaVersion: 1, runId, requestDigest, claimedAt })
    const objectSha256 = await sha256(content)
    const key = admissionKey(runId, requestDigest)
    const stored = await this.bucket.put(key, content, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { requestDigest, runId, objectSha256, disposition: 'execution-admission' },
      sha256: objectSha256,
      onlyIf: { etagDoesNotMatch: '*' },
    })
    if (stored !== null) return { acquired: true, claimedAt }
    const existing = await this.getStart(runId, requestDigest)
    if (existing === null) throw new Error('agent execution admission provenance mismatch')
    return existing
  }

  /** Observe an existing launch without consuming its immutable claim. */
  async getStart(runId: string, requestDigest: string): Promise<AgentExecutionStartClaim | null> {
    const existing = await this.bucket.get(admissionKey(runId, requestDigest))
    if (existing === null) return null
    const existingSha256 = existing?.customMetadata?.objectSha256
    if (existing.customMetadata?.requestDigest !== requestDigest
      || existing.customMetadata?.runId !== runId
      || !/^[a-f0-9]{64}$/.test(existingSha256 ?? '')
      || existingSha256 !== existing.checksums.toJSON().sha256) {
      throw new Error('agent execution admission provenance mismatch')
    }
    const existingContent = await existing.text()
    if (await sha256(existingContent) !== existingSha256) {
      throw new Error('agent execution admission provenance mismatch')
    }
    const value: unknown = JSON.parse(existingContent)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('agent execution admission content is invalid')
    }
    const admission = value as Record<string, unknown>
    if (admission.schemaVersion !== 1 || admission.runId !== runId || admission.requestDigest !== requestDigest
      || typeof admission.claimedAt !== 'string' || !Number.isFinite(Date.parse(admission.claimedAt))) {
      throw new Error('agent execution admission content is invalid')
    }
    return { acquired: false, claimedAt: admission.claimedAt }
  }

  async get(runId: string, requestDigest: string): Promise<AgentExecutionReceipt | null> {
    const object = await this.bucket.get(receiptKey(runId, requestDigest))
    if (object === null) return null
    const content = await object.text()
    const objectSha256 = await sha256(content)
    if (object.customMetadata?.requestDigest !== requestDigest
      || object.customMetadata?.runId !== runId
      || object.customMetadata?.objectSha256 !== objectSha256
      || object.checksums.toJSON().sha256 !== objectSha256) {
      throw new AgentExecutionReceiptIntegrityError('agent execution receipt provenance mismatch')
    }
    const receipt = parseExactAgentExecutionReceipt(content, requestDigest)
    if (receipt === null) throw new AgentExecutionReceiptIntegrityError('agent execution receipt content is invalid')
    return receipt
  }

  async put(runId: string, requestDigest: string, receipt: AgentExecutionReceipt, request?: AgentRequest): Promise<void> {
    if (parseExactAgentExecutionReceipt(canonicalJson(receipt), requestDigest) === null) {
      throw new TypeError('agent execution receipt is invalid')
    }
    const content = canonicalJson(receipt)
    const objectSha256 = await sha256(content)
    const monitoring = request === undefined ? {} : await receiptMonitoringMetadata(request, receipt).catch(() => ({}))
    const stored = await this.bucket.put(receiptKey(runId, requestDigest), content, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: { requestDigest, runId, objectSha256, disposition: 'exact-execution-receipt', ...monitoring },
      sha256: objectSha256,
      onlyIf: { etagDoesNotMatch: '*' },
    })
    if (stored !== null) return
    const existing = await this.get(runId, requestDigest)
    if (existing === null || canonicalJson(existing) !== content) {
      throw new Error('agent execution receipt already exists with different bytes')
    }
  }
}

export const agentExecutionReceiptWrapper = `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'

const [requestPath, resultPath] = process.argv.slice(2)
if (!requestPath || !resultPath) throw new Error('request and result paths are required')
const rawResultPath = resultPath + '.raw-' + process.pid
const code = await new Promise(resolve => {
  const child = spawn('/usr/local/bin/ack3-agent-runner', [requestPath, rawResultPath], { stdio: 'inherit' })
  child.on('close', value => resolve(value ?? 1))
  child.on('error', error => { console.error(error); resolve(1) })
})
const request = JSON.parse(await readFile(requestPath, 'utf8'))
if (!/^[a-f0-9]{64}$/.test(request.requestDigest ?? '')) throw new Error('invalid request digest')
const result = JSON.parse(await readFile(rawResultPath, 'utf8'))
result.requestDigest = request.requestDigest
const temporaryPath = resultPath + '.receipt-' + process.pid
await writeFile(temporaryPath, JSON.stringify(result), { mode: 0o600 })
await rename(temporaryPath, resultPath)
await rm(rawResultPath, { force: true })
process.exitCode = code
`

export function parseExactAgentExecutionReceipt(
  input: string,
  expectedRequestDigest: string,
): AgentExecutionReceipt | null {
  const match = classifyAgentExecutionReceipt(input, expectedRequestDigest)
  return match.status === 'exact' ? match.receipt : null
}

/** Each check an exact receipt must pass, by the field it checks; `classify` and `explain` share them. */
const receiptChecks: readonly (readonly [string, (value: Partial<AgentExecutionReceipt>) => boolean])[] = [
  ['requestDigest', value => /^[a-f0-9]{64}$/.test(value.requestDigest ?? '')],
  ['exitCode', value => Number.isSafeInteger(value.exitCode)],
  ['actorId', value => typeof value.actorId === 'string' && value.actorId.length > 0],
  ['files', value => value.files !== null && typeof value.files === 'object' && !Array.isArray(value.files)
    && Object.values(value.files).every(file => typeof file === 'string')],
  ['inputTokens', value => typeof value.inputTokens === 'number' && Number.isFinite(value.inputTokens)],
  ['outputTokens', value => typeof value.outputTokens === 'number' && Number.isFinite(value.outputTokens)],
  ['costUsd', value => typeof value.costUsd === 'number' && Number.isFinite(value.costUsd)],
  ['costAccountingComplete', value => value.costAccountingComplete === undefined || typeof value.costAccountingComplete === 'boolean'],
  ['stderr', value => typeof value.stderr === 'string'],
  ['nativeSearchEvidence', value => validNativeSearchEvidence(value.nativeSearchEvidence)],
  ['subscriptionLimits', value => validSubscriptionLimits(value.subscriptionLimits)],
  ['subscriptionWaits', value => validSubscriptionWaits(value.subscriptionWaits)],
  ['subscriptionSwitches', value => validSubscriptionSwitches(value.subscriptionSwitches)],
  ['advisorCalls', value => validAdvisorCalls(value.advisorCalls)],
  ['providerRequests', value => value.providerRequests === undefined
    || (Array.isArray(value.providerRequests) && value.providerRequests.length <= 2_000
      && value.providerRequests.every(validProviderRequestTelemetry))],
]

export function classifyAgentExecutionReceipt(
  input: string,
  expectedRequestDigest: string,
): AgentExecutionReceiptMatch {
  try {
    const value = JSON.parse(input) as Partial<AgentExecutionReceipt>
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || !receiptChecks.every(([, check]) => check(value))) return { status: 'invalid' }
    const receipt = value as AgentExecutionReceipt
    return receipt.requestDigest === expectedRequestDigest
      ? { status: 'exact', receipt }
      : { status: 'stale', receipt }
  } catch {
    return { status: 'invalid' }
  }
}

/** Why a receipt is not the exact one, for the operator's log: never its content, only sizes and field names. */
export function explainAgentExecutionReceipt(input: string, expectedRequestDigest: string): string {
  const size = `${new TextEncoder().encode(input).byteLength} bytes`
  let value: Partial<AgentExecutionReceipt>
  try { value = JSON.parse(input) as Partial<AgentExecutionReceipt> } catch { return `not valid JSON (${size})` }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return `not a JSON object (${size})`
  const failed = receiptChecks.filter(([, check]) => !check(value)).map(([name]) => name)
  if (failed.length > 0) return `invalid ${failed.join(', ')} (${size})`
  return value.requestDigest === expectedRequestDigest ? `exact (${size})` : `belongs to another request (${size})`
}
