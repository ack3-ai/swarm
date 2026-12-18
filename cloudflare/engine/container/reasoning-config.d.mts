import type { ModelConnection, ReasoningEffort, SubagentPolicy, ThinkingMode } from '../src/contracts.js'

interface ReasoningInput {
  reasoningEffort: ReasoningEffort
  thinking?: ThinkingMode
}

export function validateCoreReasoning(input: ReasoningInput): { reasoningEffort: ReasoningEffort }
export function dshReasoningConfig(input: ReasoningInput): {
  thinking: ThinkingMode
  reasoningEffort: 'off' | 'low' | 'high' | 'max'
}
export function renderDshReasoningPatch(input: ReasoningInput & {
  provider?: string
  model: string
  connection?: ModelConnection
  subagents?: SubagentPolicy
  searchAttribution?: { agent: string, stage: string, wave: string, task: string }
}): string

export function validCodexAccessProgram(backend: string | undefined, program: unknown): boolean
export function validClaudeAccounts(names: unknown): names is readonly string[]
export const ADVISOR_POLICY_KEYS: readonly string[]
export function validAdvisorPolicy(policy: unknown): policy is import('../src/contracts.js').AdvisorPolicy
export function advisorPolicyIssue(policy: unknown): string | undefined
export const ADVISOR_BACKENDS: readonly string[]
export function advisorCredentialBindings(policy: import('../src/contracts.js').AdvisorPolicy | undefined): string[]
export function validAdvisorCredential(policy: import('../src/contracts.js').AdvisorPolicy | undefined, name: string, value: unknown): boolean
export function codexLoginAccountId(auth: string): string | null
export function advisorAppliesToResearch(policy: { fromWave?: number; lanes?: number }, wave: number, lane: number): boolean
export function modelHeaderCredentialNames(connection?: ModelConnection): string[]
