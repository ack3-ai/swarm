import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { DEFAULT_TIME_BUDGET } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { SandboxAgentProvider, TIME_BUDGET_PATH } from '../src/sandbox-provider.js'
import { validateReleasePackage } from '../src/validation.js'

// Item 17: researchTimeBudgetMinutes, an `ack3-time-left` budget per research attempt.
const manifest = (fields: Record<string, unknown> = {}): any => ({ ...structuredClone(document), id: 'time-budget', ...fields })
const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))
const research = (definition: ExperimentDefinition) => tasks(definition).find(task => task.promptKind === 'research')!
const prompt = (definition: ExperimentDefinition, task: TaskDefinition) => renderTaskPrompt({ definition, task,
  stageKind: definition.stages.find(stage => stage.waves.some(wave => wave.tasks.includes(task)))!.kind, visibleArtifacts: [],
  deadline: '2026-11-25T00:00:00.000Z' })

async function prepared(definition: ExperimentDefinition, task: TaskDefinition) {
  const provider = new SandboxAgentProvider({ ACK3_CODEX_AUTH_JSON: 'synthetic', ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any)
  Object.assign(provider, { runs: { getRelease: async () => ({ body: { definition } }) } })
  const writes = new Map<string, string>(), commands: string[] = []
  await (provider as any).prepareSandbox({
    mkdir: async () => {}, writeFile: async (path: string, content: string) => { writes.set(path, content) },
    exists: async (path: string) => ({ success: true, exists: path.includes('/source-tree-') }),
    exec: async (command: string) => { commands.push(command); return { success: true, stdout: '', stderr: '' } },
  }, { releaseDigest: 'a'.repeat(64), task })
  return { writes, commands }
}

describe('research time budget', () => {
  it('is opt-in: without it the release and the research prompt are unchanged', () => {
    const plain = compile(manifest(), prompts)
    expect(plain.definition.researchTimeBudgetMinutes).toBeUndefined()
    expect(plain.definition.prompts.timeBudget).toBeUndefined()
    expect(prompt(plain.definition, research(plain.definition))).not.toContain('ack3-time-left')
  })

  it('tells each researcher its budget, and only researchers', () => {
    const { definition } = compile(manifest({ researchTimeBudgetMinutes: 90 }), prompts)
    expect(definition.researchTimeBudgetMinutes).toBe(90)
    expect(definition.prompts.timeBudget).toBe(DEFAULT_TIME_BUDGET)
    expect(prompt(definition, research(definition))).toContain('Time budget: about 90 minutes for this task. Run ack3-time-left')
    const verifier = tasks(definition).find(task => task.promptKind === 'verification')!
    expect(prompt(definition, verifier)).not.toContain('ack3-time-left')
  })

  it('rejects budgets out of range and a sealed text without minutes', () => {
    for (const value of [4, 1441, 30.5, '60']) {
      expect(() => compile(manifest({ researchTimeBudgetMinutes: value }), prompts)).toThrow('researchTimeBudgetMinutes')
    }
    const body = structuredClone(compile(manifest({ researchTimeBudgetMinutes: 60 }), prompts))
    body.definition.prompts.timeBudget = 'Hurry.'
    expect(() => validateReleasePackage(body)).toThrow('names {{MINUTES}}')
    const stray = structuredClone(compile(manifest(), prompts))
    stray.definition.prompts.timeBudget = 'About {{MINUTES}} minutes.'
    expect(() => validateReleasePackage(stray)).toThrow('timeBudget is sealed exactly')
  })

  it('writes the attempt\'s budget at launch for research and removes a stale one for other tasks', async () => {
    const { definition } = compile(manifest({ researchTimeBudgetMinutes: 90 }), prompts)
    const before = Date.now()
    const launch = await prepared(definition, research(definition))
    const budget = JSON.parse(launch.writes.get(TIME_BUDGET_PATH)!)
    expect(budget.minutes).toBe(90)
    expect(Date.parse(budget.startedAt)).toBeGreaterThanOrEqual(before - 1000)
    expect(launch.commands).toContain(`chmod 0444 ${TIME_BUDGET_PATH}`)
    const verification = await prepared(definition, tasks(definition).find(task => task.promptKind === 'verification')!)
    expect(verification.writes.has(TIME_BUDGET_PATH)).toBe(false)
    expect(verification.commands).toContain(`rm -f ${TIME_BUDGET_PATH}`)
  })
})
