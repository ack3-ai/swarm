import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { canonicalJson } from '../src/canonical.js'
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { assertAmendmentFrontier } from '../src/manifest-amendment.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { SandboxAgentProvider } from '../src/sandbox-provider.js'
import { compiledTaskContract } from '../src/task-contract.js'
import { validateExperiment } from '../src/validation.js'
import { loadAuditConfig } from '../tools/load-audit-config.js'

vi.mock('../src/agent-sandbox-client.js', () => ({ getAgentSandbox: vi.fn() }))

// Feature: a pool may name its own partial prompt file; its texts replace the main file's for that pool's tasks.
const deadline = '2026-11-17T00:00:00.000Z'
const profile = {
  discovery: 'Read one contract at a time and list each risk you see.',
  'negative-review': 'Check each refutation once more, one at a time.',
  instructions: { assignmentPreamble: 'Do only this task.', searchQuestion: 'call {{TOOL}} and ask how this code can fail.' },
}
const base = { ...document, forceSearch: true, nativeSearch: {} }
const withProfile = { ...base, modelPools: document.modelPools.map(pool =>
  pool.id === 'deepseek' ? { ...pool, promptFile: 'prompts-short.json' } : pool) }
const compileWith = (contents: unknown, config: unknown = withProfile) => compile(config, prompts, undefined, { deepseek: contents }).definition
const plain = compile(base, prompts).definition
const custom = compileWith(profile)
const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage =>
  stage.waves.flatMap(wave => wave.tasks.map(task => ({ task, stageKind: stage.kind }))))
const render = (definition: ExperimentDefinition, task: TaskDefinition, stageKind: ExperimentDefinition['stages'][number]['kind']) =>
  renderTaskPrompt({ definition, task, stageKind, visibleArtifacts: [], deadline })

describe('prompt profiles per pool', () => {
  const directories: string[] = []
  afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

  it('leaves releases without pool prompt files unchanged', () => {
    expect(plain).not.toHaveProperty('poolPrompts')
    expect(canonicalJson(compile(base, prompts, undefined, {}).definition)).toBe(canonicalJson(plain))
  })

  it('seals only the texts the pool file sets, next to an unchanged main catalog and topology', () => {
    expect(custom.poolPrompts).toEqual({ deepseek: {
      stagePrompts: { discovery: profile.discovery, 'negative-review': profile['negative-review'] },
      prompts: profile.instructions,
    } })
    expect(custom.prompts).toEqual(plain.prompts)
    expect(custom.stagePrompts).toEqual(plain.stagePrompts)
    expect(custom.stages).toEqual(plain.stages)
    expect(custom.pools).toEqual(plain.pools)
    for (const pool of custom.pools) expect(pool).not.toHaveProperty('promptFile')
    // Keys of stages the audit does not run are not sealed.
    expect(compileWith({ ...profile, recon: 'Unused here.' }).poolPrompts).toEqual(custom.poolPrompts)
  })

  it('renders the overrides for the pool\'s tasks in every stage it runs, and the main texts elsewhere', () => {
    const kinds = new Set<string>()
    for (const { task, stageKind } of tasks(custom)) {
      const prompt = render(custom, task, stageKind)
      if (task.modelPool !== 'deepseek') {
        expect(prompt).toBe(render(plain, task, stageKind))
        continue
      }
      kinds.add(task.promptKind)
      expect(prompt).not.toBe(render(plain, task, stageKind))
      expect(prompt).toContain('call mcp__exa__web_search_exa and ask how this code can fail.')
      expect(prompt).not.toContain(plain.prompts.searchQuestion.replace('{{TOOL}}', 'mcp__exa__web_search_exa'))
      // Keys the pool file does not set fall back to the main file.
      expect(prompt).toContain(plain.prompts.searchPrivacy)
      const own = task.promptKind === 'research' ? profile.discovery : profile['negative-review']
      expect(prompt).toContain(`Stage instructions:\n${own}`)
      expect(prompt).not.toContain(plain.stagePrompts[stageKind as 'discovery']!)
      if (task.promptKind === 'negative-review') expect(prompt).toContain('Do only this task.')
    }
    expect([...kinds].toSorted()).toEqual(['negative-review', 'research'])
  })

  it('refuses unknown keys, changed placeholders, empty texts and unmatched files', () => {
    expect(() => compileWith({ system: 'x' })).toThrow('model pool deepseek promptFile: unknown prompt stage: system')
    expect(() => compileWith({ instructions: { hiddenGuidance: 'x' } })).toThrow('model pool deepseek promptFile: unknown instruction: hiddenGuidance')
    expect(() => compileWith({ discovery: ' ' })).toThrow('model pool deepseek promptFile: prompt for discovery must be non-empty text')
    expect(() => compileWith({ instructions: { assignmentPreamble: '' } }))
      .toThrow('model pool deepseek promptFile: instruction assignmentPreamble must be non-empty text')
    expect(() => compileWith([])).toThrow('model pool deepseek promptFile: prompt file must contain an object keyed by stage')
    for (const searchQuestion of ['ask how this code can fail.', 'call {{TOOL}} before {{DEADLINE}}.']) {
      expect(() => compileWith({ instructions: { searchQuestion } }))
        .toThrow('model pool deepseek prompt override searchQuestion must keep exactly the placeholders of the text it replaces: {{TOOL}}')
    }
    expect(() => compileWith({ discovery: 'Use {{TOOL}} first.' }))
      .toThrow('model pool deepseek prompt override discovery must keep exactly the placeholders of the text it replaces: none')
    // A placeholder may repeat, and the texts may otherwise differ freely.
    expect(() => compileWith({ instructions: { searchQuestion: 'call {{TOOL}}; if that fails, call {{TOOL}} again.' } })).not.toThrow()
    expect(() => compileWith({ recon: 'Unused here.', instructions: { pocCapture: 'Not sealed without keepPocs.' } }))
      .toThrow('model pool deepseek promptFile sets no prompt that this audit uses')
    expect(() => compile(withProfile, prompts)).toThrow('model pool deepseek promptFile contents are required')
    expect(() => compile(base, prompts, undefined, { deepseek: profile })).toThrow('model pool deepseek prompt text requires promptFile')
    expect(() => compile(base, prompts, undefined, { ghost: profile })).toThrow('model pool ghost prompt text requires promptFile')
    const unnamed = { ...base, modelPools: document.modelPools.map(pool => pool.id === 'deepseek' ? { ...pool, promptFile: ' ' } : pool) }
    expect(() => compileWith(profile, unnamed)).toThrow('model pool deepseek promptFile must name a file')
  })

  it('validates sealed overrides when a stored release is read', () => {
    const stored = (poolPrompts: unknown) => ({ ...custom, poolPrompts }) as ExperimentDefinition
    expect(() => validateExperiment(custom)).not.toThrow()
    expect(() => validateExperiment(stored({}))).toThrow('poolPrompts must name at least one model pool')
    expect(() => validateExperiment(stored({ ghost: custom.poolPrompts!.deepseek }))).toThrow('poolPrompts names unknown model pool ghost')
    expect(() => validateExperiment(stored({ deepseek: {} }))).toThrow('model pool deepseek prompt overrides must not be empty')
    expect(() => validateExperiment(stored({ deepseek: { ...custom.poolPrompts!.deepseek, extra: {} } })))
      .toThrow('experiment.poolPrompts.deepseek has unknown keys: extra')
    expect(() => validateExperiment(stored({ deepseek: { prompts: { pocCapture: 'x' } } })))
      .toThrow('model pool deepseek prompt override pocCapture replaces no sealed prompt')
    expect(() => validateExperiment(stored({ deepseek: { stagePrompts: { recon: 'x' } } })))
      .toThrow('model pool deepseek prompt override recon replaces no sealed prompt')
    expect(() => validateExperiment(stored({ deepseek: { prompts: { searchQuestion: 'no tool' } } })))
      .toThrow('model pool deepseek prompt override searchQuestion must keep exactly the placeholders')
    expect(() => validateExperiment(stored({ deepseek: { prompts: { searchQuestion: 7 } } })))
      .toThrow('model pool deepseek prompt override searchQuestion must be non-empty text')
  })

  it('reads each pool prompt file next to the audit config', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pool-prompts-'))
    directories.push(directory)
    const example = JSON.parse(await readFile(new URL('../../../docs/examples/audit.json', import.meta.url), 'utf8'))
    const pools = example.modelPools.map((pool: { id: string }, index: number) => index === 0 ? { ...pool, promptFile: 'prompts-pool.json' } : pool)
    await writeFile(join(directory, 'prompts.json'), JSON.stringify(prompts))
    await writeFile(join(directory, 'prompts-pool.json'), JSON.stringify({ discovery: 'Pool discovery text.' }))
    await writeFile(join(directory, 'audit.json'), JSON.stringify({ ...example, promptFile: 'prompts.json', modelPools: pools }))
    const definition = (await loadAuditConfig(join(directory, 'audit.json'))).definition
    expect(definition.poolPrompts).toEqual({ [pools[0].id]: { stagePrompts: { discovery: 'Pool discovery text.' } } })
    await writeFile(join(directory, 'missing.json'), JSON.stringify({ ...example, promptFile: 'prompts.json',
      modelPools: pools.map((pool: object, index: number) => index === 0 ? { ...pool, promptFile: 'absent.json' } : pool) }))
    await expect(loadAuditConfig(join(directory, 'missing.json'))).rejects.toThrow('ENOENT')
  })

  it('writes the pool\'s researcher protocol into its workspaces and task contracts', async () => {
    const protocol = 'Pool protocol: read /workspace/source one file at a time.'
    const definition = compileWith({ instructions: { researcherProtocol: protocol } })
    const research = (pool: string) => tasks(definition).find(entry => entry.task.promptKind === 'research' && entry.task.modelPool === pool)!.task
    for (const [pool, expected] of [['deepseek', protocol], ['luna', plain.prompts.researcherProtocol]] as const) {
      const provider = new SandboxAgentProvider({ ACK3_CODEX_AUTH_JSON: 'synthetic', ACK3_CODEX_WORKSPACE_ID: 'synthetic' } as any)
      Object.assign(provider, { runs: { getRelease: async () => ({ body: { definition } }) } })
      const writes = new Map<string, string>()
      await (provider as any).prepareSandbox({
        mkdir: async () => {}, writeFile: async (path: string, content: string) => { writes.set(path, content) },
        exists: async (path: string) => ({ success: true, exists: path.includes('/source-tree-') }),
        exec: async () => ({ success: true, stdout: '', stderr: '' }),
      }, { releaseDigest: 'a'.repeat(64), task: research(pool) })
      expect(writes.get('/control/researcher-protocol.md')?.startsWith(`${expected}\n\n`)).toBe(true)
      expect(compiledTaskContract(definition, 'discovery', research(pool))).toContain(JSON.stringify(expected))
    }
  })

  describe('forks', () => {
    // Stages: preflight 0, discovery 1, synthesis 2, coverage 3, negative review 4, verification 5, reporting 6.
    const afterReview = { stageIndex: 5, waveIndex: 0 }
    const changedReview = compileWith({ ...profile, 'negative-review': 'Another review text.' })

    it('keeps stages whose rendered prompts are unchanged', () => {
      expect(() => assertAmendmentFrontier(custom, compileWith(structuredClone(profile)), afterReview)).not.toThrow()
      // The review has not run yet, so its new text applies.
      expect(() => assertAmendmentFrontier(custom, changedReview, { stageIndex: 4, waveIndex: 0 })).not.toThrow()
      // Adding a profile before discovery has finished is allowed too.
      expect(() => assertAmendmentFrontier(plain, custom, { stageIndex: 1, waveIndex: 0 })).not.toThrow()
    })

    it('refuses a changed profile for later stages that ran under the old text, naming the pool', () => {
      expect(() => assertAmendmentFrontier(custom, changedReview, afterReview)).toThrow('manifest amendment changes a sealed stage: '
        + 'negative-review (prompts of pool deepseek changed; task negative-review-replica renders different instructions); '
        + 'invalidate its consumers first')
      expect(() => assertAmendmentFrontier(custom, changedReview, { stageIndex: 4, waveIndex: 1 })).toThrow('manifest amendment changes '
        + 'a sealed wave: disposition-review of stage negative-review (prompts of pool deepseek changed; task negative-review-replica '
        + 'renders different instructions); invalidate its consumers first')
    })

    it('refuses a changed, added or removed profile for discovery that ran under the old text, naming the pool', () => {
      const afterDiscovery = { stageIndex: 2, waveIndex: 0 }
      const refusal = 'manifest amendment changes a sealed stage: discovery, pool deepseek (its tasks or rendered instructions differ); '
        + 'invalidate its consumers first'
      for (const [previous, next] of [
        [custom, compileWith({ ...profile, discovery: 'Another discovery text.' })],
        [custom, compileWith({ ...profile, instructions: { ...profile.instructions, researcherProtocol: 'Another protocol.' } })],
        [plain, custom],
        [custom, plain],
      ] as const) expect(() => assertAmendmentFrontier(previous, next, afterDiscovery)).toThrow(refusal)
    })
  })
})
