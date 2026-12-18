import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { canonicalJson } from '../src/canonical.js'
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { AgentRequest, ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { classifyAgentExecutionReceipt } from '../src/agent-execution-receipt.js'
import { DEFAULT_ADVISOR, DEFAULT_ADVISOR_SYSTEM } from '../src/methods/system-prompts.js'
import { executionRequestBody } from '../src/native-request.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { sealReleasePackage } from '../src/release.js'
import { assertReleaseProviderCredentials } from '../src/release-provider-credentials.js'
import { agentProcessEnvironment } from '../src/sandbox-provider.js'
import { validateExperiment, validateReleasePackage } from '../src/validation.js'

// The advisor: a pool's agents may ask a stronger Claude model with `ack3-advise`.
const advisor = { model: 'claude-opus-5-5', credentialSource: 'CLAUDE_ADVISOR_OAUTH_TOKEN' }
const manifest = (advised: Record<string, unknown> | null = advisor): any => ({ ...structuredClone(document), id: 'consult',
  modelPools: document.modelPools.map(pool => pool.id === 'deepseek' && advised !== null ? { ...pool, advisor: advised } : pool) })
const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage => stage.waves.flatMap(wave =>
  wave.tasks.map(task => ({ task, stage, wave }))))
const find = (definition: ExperimentDefinition, id: string) => tasks(definition).find(entry => entry.task.id === id)!
const prompt = (definition: ExperimentDefinition, task: TaskDefinition) => renderTaskPrompt({ definition, task,
  stageKind: definition.stages.find(stage => stage.waves.some(wave => wave.tasks.includes(task)))!.kind, visibleArtifacts: [],
  deadline: '2026-12-07T00:00:00.000Z' })
const request = (definition: ExperimentDefinition, id: string, extra: Partial<AgentRequest> = {}): AgentRequest => {
  const { task, stage, wave } = find(definition, id)
  return { experimentId: definition.id, runId: 'advisor-run', stage, wave, task, prompt: 'fixture',
    promptDigest: 'd'.repeat(64), visibleArtifacts: [], releaseDigest: 'e'.repeat(64), attempt: 1, diagnostics: [],
    repairFiles: {}, freshContext: false, continuationMode: 'new', sessionId: null, ...extra } as AgentRequest
}

describe('advisor config', () => {
  it('is opt-in: without it the release and every prompt are unchanged', async () => {
    const plain = compile(manifest(null), prompts)
    expect(canonicalJson(plain)).not.toMatch(/advisor|ack3-advise/i)
    expect(compile({ ...manifest(null), modelPools: manifest(null).modelPools }, prompts)).toEqual(plain)
    for (const { task } of tasks(plain.definition)) {
      if (task.providerClass !== 'deterministic') expect(prompt(plain.definition, task)).not.toContain('ack3-advise')
    }
    expect((await sealReleasePackage(plain)).digest).not.toBe((await sealReleasePackage(compile(manifest(), prompts))).digest)
  })

  it('seals the advisor with its defaults on the pool and all of its tasks, and tells only those agents', () => {
    const { definition } = compile(manifest(), prompts)
    expect(() => validateExperiment(definition)).not.toThrow()
    const policy = { ...advisor, maxUses: 3, reasoningEffort: 'high' }
    expect(definition.pools.find(pool => pool.id === 'deepseek')!.advisor).toEqual(policy)
    expect(definition.pools.find(pool => pool.id !== 'deepseek')).not.toHaveProperty('advisor')
    expect(definition.prompts.advisor).toBe(DEFAULT_ADVISOR)
    expect(definition.prompts.advisorSystem).toBe(DEFAULT_ADVISOR_SYSTEM)
    const advised = tasks(definition).filter(({ task }) => task.modelPool === 'deepseek')
    expect(advised.length).toBeGreaterThan(1)
    for (const { task } of tasks(definition)) {
      if (task.modelPool === 'deepseek') {
        expect(task.advisor).toEqual(policy)
        expect(prompt(definition, task)).toContain('Advisor: a stronger model answers your questions in this task (at most 3).')
      } else {
        expect(task).not.toHaveProperty('advisor')
        if (task.providerClass !== 'deterministic') expect(prompt(definition, task)).not.toContain('ack3-advise')
      }
    }
  })

  it('takes maxUses, effort, fallback accounts and prompt-file texts', () => {
    const custom = { ...advisor, maxUses: 5, reasoningEffort: 'max', fallbackCredentialSources: ['CLAUDE_SPARE_OAUTH_TOKEN'] }
    const texts = { ...prompts, instructions: { ...(prompts as any).instructions,
      advisor: 'Ask `ack3-advise` up to {{USES}} times.', advisorSystem: 'Be blunt.' } }
    const { definition } = compile(manifest(custom), texts)
    const task = advisedTask(definition)
    expect(task.advisor).toEqual(custom)
    expect(prompt(definition, task)).toContain('Ask `ack3-advise` up to 5 times.')
    expect(definition.prompts.advisorSystem).toBe('Be blunt.')
  })

  it('rejects invalid advisors and advisor texts sealed without one', () => {
    for (const change of [{ model: 'gpt-6' }, { credentialSource: 'CLAUDE_CODE_OAUTH_TOKEN' }, { credentialSource: 'DEEPSEEK_API_KEY' },
      { maxUses: 0 }, { maxUses: 21 }, { reasoningEffort: 'none' }, { fallbackCredentialSources: ['CLAUDE_ADVISOR_OAUTH_TOKEN'] }]) {
      expect(() => compile(manifest({ ...advisor, ...change }), prompts), JSON.stringify(change)).toThrow('has an invalid advisor')
    }
    expect(() => compile(manifest({ ...advisor, token: 'x' }), prompts)).toThrow('token')
    const stray = structuredClone(compile(manifest(null), prompts))
    stray.definition.prompts.advisor = 'Up to {{USES}}.'
    expect(() => validateReleasePackage(stray)).toThrow('advisor instructions are sealed exactly')
    const noUses = structuredClone(compile(manifest(), prompts))
    noUses.definition.prompts.advisor = 'Ask the advisor.'
    expect(() => validateReleasePackage(noUses)).toThrow('names {{USES}}')
    const drift = structuredClone(compile(manifest(), prompts))
    advisedTask(drift.definition).advisor = { ...advisedTask(drift.definition).advisor!, maxUses: 9 }
    expect(() => validateReleasePackage(drift)).toThrow('does not preserve a configured model pool execution profile')
  })

  it('sends the policy and instructions to the runner, and the tokens only in the root environment', async () => {
    const { definition } = compile(manifest(), prompts)
    const id = advisedTask(definition).id
    const body = executionRequestBody(request(definition, id, { advisorInstructions: 'Advise.' }), 'workspace')
    expect(body.advisor).toEqual({ ...advisor, maxUses: 3, reasoningEffort: 'high', instructions: 'Advise.' })
    expect(canonicalJson(body)).not.toContain('sk-ant-oat')
    const other = tasks(definition).find(({ task }) => task.providerClass !== 'deterministic' && task.advisor === undefined)!.task
    expect(executionRequestBody(request(definition, other.id), 'workspace')).not.toHaveProperty('advisor')
    const env = agentProcessEnvironment(request(definition, id), { PROVIDER_A_API_KEY: 'sk-deepseek',
      CLAUDE_ADVISOR_OAUTH_TOKEN: 'sk-ant-oat-advisor' } as any, {})
    expect(env.CLAUDE_ADVISOR_OAUTH_TOKEN).toBe('sk-ant-oat-advisor')
    expect(() => agentProcessEnvironment(request(definition, id), { PROVIDER_A_API_KEY: 'sk-deepseek' } as any, {}))
      .toThrow('agent credential CLAUDE_ADVISOR_OAUTH_TOKEN is missing')
    const bound = (token: unknown) => ({ ACK3_CODEX_AUTH_JSON: '', ACK3_CODEX_WORKSPACE_ID: '', PROVIDER_A_API_KEY: 'sk-deepseek',
      EXA_API_KEY: 'exa', CLAUDE_ADVISOR_OAUTH_TOKEN: token })
    const only = [advisedTask(definition)]
    await expect(assertReleaseProviderCredentials(definition, bound('sk-ant-oat-advisor'), only)).resolves.toBeUndefined()
    await expect(assertReleaseProviderCredentials(definition, bound(undefined), only))
      .rejects.toThrow('advisor credential CLAUDE_ADVISOR_OAUTH_TOKEN is missing or invalid')
  })

  it('names the rule an invalid advisor breaks', () => {
    for (const [change, rule] of [[{ maxUses: 0 }, 'maxUses must be a whole number from 1 to 20'],
      [{ model: 'gpt-6' }, 'a Claude advisor needs a claude-* model'],
      [{ credentialSource: 'CLAUDE_CODE_OAUTH_TOKEN' }, 'credentialSource must not be CLAUDE_CODE_OAUTH_TOKEN'],
      [{ backend: 'gemini' }, 'backend must be claude, dsh-chat-completions, codex or left out'],
      [{ colour: 'red' }, 'unknown keys: colour']] as const) {
      expect(() => compile(manifest({ ...advisor, ...change }), prompts), JSON.stringify(change)).toThrow(rule)
    }
  })

  it('any model can advise: a chat-completions model on an API key, GPT on a Codex login', async () => {
    const glm = { backend: 'dsh-chat-completions', provider: 'example-provider', model: 'glm-5.3', reasoningEffort: 'max', maxUses: 2,
      connection: { baseUrl: 'https://api.example.test/v1', apiKeyEnv: 'GLM_API_KEY' } }
    const gpt = { backend: 'codex', model: 'gpt-model', credentialSource: 'CODEX_ADVISOR_AUTH_JSON' }
    const dsh = compile(manifest(glm), prompts)
    expect(() => validateReleasePackage(dsh)).not.toThrow()
    expect(advisedTask(dsh.definition).advisor).toEqual(glm)
    expect(prompt(dsh.definition, advisedTask(dsh.definition))).toContain('ack3-advise')
    const codex = compile(manifest(gpt), prompts)
    expect(advisedTask(codex.definition).advisor).toEqual({ ...gpt, maxUses: 3, reasoningEffort: 'high' })
    for (const bad of [{ ...glm, reasoningEffort: 'medium' }, { ...glm, connection: { ...glm.connection, baseUrl: 'http://x.test' } },
      { ...glm, credentialSource: 'GLM_API_KEY' }, { ...gpt, credentialSource: 'CLAUDE_ADVISOR_OAUTH_TOKEN' }, { ...gpt, backend: 'gemini' }]) {
      expect(() => compile(manifest(bad), prompts), JSON.stringify(bad)).toThrow('has an invalid advisor')
    }
    // The key and login reach only the root environment, and are checked when the audit starts.
    const id = advisedTask(dsh.definition).id
    const env = agentProcessEnvironment(request(dsh.definition, id), { PROVIDER_A_API_KEY: 'sk-deepseek', GLM_API_KEY: 'sk-glm' } as any, {})
    expect(env.GLM_API_KEY).toBe('sk-glm')
    const base = { ACK3_CODEX_AUTH_JSON: '', ACK3_CODEX_WORKSPACE_ID: '', PROVIDER_A_API_KEY: 'sk-deepseek', EXA_API_KEY: 'exa' }
    await expect(assertReleaseProviderCredentials(dsh.definition, { ...base, GLM_API_KEY: 'sk-glm' }, [advisedTask(dsh.definition)]))
      .resolves.toBeUndefined()
    await expect(assertReleaseProviderCredentials(dsh.definition, base, [advisedTask(dsh.definition)]))
      .rejects.toThrow('advisor credential GLM_API_KEY is missing or invalid')
    const login = JSON.stringify({ tokens: { account_id: '0d6a1f9e-1111-4222-8333-444455556666', access_token: 'a' } })
    await expect(assertReleaseProviderCredentials(codex.definition, { ...base, CODEX_ADVISOR_AUTH_JSON: login }, [advisedTask(codex.definition)]))
      .resolves.toBeUndefined()
    await expect(assertReleaseProviderCredentials(codex.definition, { ...base, CODEX_ADVISOR_AUTH_JSON: '{}' }, [advisedTask(codex.definition)]))
      .rejects.toThrow('advisor credential CODEX_ADVISOR_AUTH_JSON is missing or invalid')
    // The same key as the pool's own is allowed: the agent already holds it.
    const shared = compile(manifest({ ...glm, connection: { ...glm.connection, apiKeyEnv: 'PROVIDER_A_API_KEY' } }), prompts)
    expect(() => validateReleasePackage(shared)).not.toThrow()
  })

  it('accepts receipts with the advisor calls and rejects malformed ones', () => {
    const receipt = (advisorCalls: unknown) => JSON.stringify({ requestDigest: 'a'.repeat(64), exitCode: 0, actorId: 'x', files: {},
      inputTokens: 1, outputTokens: 1, costUsd: 0, stderr: '', advisorCalls })
    const answered = { startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:01:00.000Z', outcome: 'answered',
      account: 'CLAUDE_ADVISOR_OAUTH_TOKEN', inputTokens: 10, outputTokens: 2 }
    const { account: _, ...unavailable } = { ...answered, outcome: 'unavailable', inputTokens: 0, outputTokens: 0 }
    expect(classifyAgentExecutionReceipt(receipt([answered, unavailable]), 'a'.repeat(64)).status).toBe('exact')
    expect(classifyAgentExecutionReceipt(receipt(undefined), 'a'.repeat(64)).status).toBe('exact')
    for (const account of ['GLM_API_KEY', 'CODEX_ADVISOR_AUTH_JSON']) {
      expect(classifyAgentExecutionReceipt(receipt([{ ...answered, account }]), 'a'.repeat(64)).status, account).toBe('exact')
    }
    for (const bad of [{}, [{ ...answered, outcome: 'maybe' }], [{ ...answered, account: 'sk-ant-oat' }],
      [{ ...unavailable, account: 'CLAUDE_ADVISOR_OAUTH_TOKEN' }], [{ ...answered, endedAt: '2026-12-07T09:00:00.000Z' }],
      [{ ...answered, text: 'answer' }], [{ ...answered, inputTokens: -1 }]]) {
      expect(classifyAgentExecutionReceipt(receipt(bad), 'a'.repeat(64)).status, JSON.stringify(bad)).toBe('invalid')
    }
  })
})

function advisedTask(definition: ExperimentDefinition): TaskDefinition {
  return tasks(definition).find(({ task }) => task.modelPool === 'deepseek' && task.promptKind === 'research')!.task
}
