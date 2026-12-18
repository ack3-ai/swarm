import { expect, it } from 'vitest'
import example from '../../../docs/examples/audit.json' with { type: 'json' }
import { compileExperimentConfig } from './support/compile-config.js'
import { mandatorySearchRequirement } from '../src/native-research.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { researchIndexShort, searchLog } from '../src/accepted-mounts.js'
import { validateExperiment } from '../src/validation.js'
import { canonicalJson } from '../src/canonical.js'

const config = (extra: Record<string, unknown>) => ({ ...example, ...extra })
const discoveryTasks = (definition: any) => definition.stages.find((stage: any) => stage.kind === 'discovery').waves
  .map((wave: any) => wave.tasks.filter((task: any) => task.promptKind === 'research'))

it('requires search only in the first forceSearchWaves discovery waves', () => {
  const plain = compileExperimentConfig(example).definition
  expect(plain).not.toHaveProperty('forceSearchWaves')
  expect(canonicalJson(compileExperimentConfig(config({ forceSearchWaves: undefined })).definition)).toBe(canonicalJson(plain))
  const definition = compileExperimentConfig(config({ forceSearchWaves: 1 })).definition
  const waves = discoveryTasks(definition)
  expect(waves.length).toBeGreaterThan(1)
  expect(mandatorySearchRequirement(definition, waves[0][0], 'discovery')).toBe('leads')
  expect(mandatorySearchRequirement(definition, waves[1][0], 'discovery')).toBeUndefined()
  expect(mandatorySearchRequirement(plain, discoveryTasks(plain)[1][0], 'discovery')).toBe('leads')
  expect(() => compileExperimentConfig(config({ forceSearchWaves: 0 }))).toThrow('forceSearchWaves')
  expect(() => compileExperimentConfig(config({ forceSearchWaves: 1, forceSearchStages: ['coverage'] }))).toThrow('forceSearch in discovery')
})

it('states a search budget in the prompt only when searchLimits is set', () => {
  const plain = compileExperimentConfig(example).definition
  const limited = compileExperimentConfig(config({ searchLimits: { searches: 3, fetches: 2 } })).definition
  const task = discoveryTasks(limited)[0][0]
  const render = (definition: any) => renderTaskPrompt({ definition, task, stageKind: 'discovery', visibleArtifacts: [], deadline: 'fixed' } as any)
  expect(render(plain)).not.toContain('Search budget')
  expect(render(limited)).toContain('Search budget: use at most 3 web searches and 2 page fetches in this task.')
  expect(render(limited)).toContain('/workspace/accepted/search-log.md')
  const tampered = structuredClone(limited) as any
  tampered.searchLimits = { searches: 0 }
  expect(() => validateExperiment(tampered)).toThrow('searchLimits')
})

it('lists accepted searches and one line per observation for every pool', () => {
  const artifact = (taskId: string, observations: string[], checks: any[] = []) => ({ status: 'accepted', taskId, waveId: 'wave-1',
    provider: 'p', protocol: { research: { observations: observations.map(id => ({ id, statement: `statement of ${id}` })), leadChecks: checks } } })
  const artifacts = [
    artifact('pool-deepseek-wave-1-research-1', ['O-1', 'O-2'], [{ observationId: 'O-2', conclusion: 'refuted',
      evidence: 'the verifier rejects the tampered commitment', researchQueries: ['transcript challenge before commitment absorbed'] }]),
    artifact('pool-codex-wave-1-research-1', ['O-3']),
  ] as any
  const short = researchIndexShort(artifacts)
  expect(short).toContain('## codex (1)\n- O-3 | wave-1 | reported | statement of O-3')
  expect(short).toContain('- O-2 | wave-1 | lead refuted | statement of O-2')
  expect(searchLog(artifacts)).toContain('- "transcript challenge before commitment absorbed" | pool-deepseek-wave-1-research-1 | O-2 refuted: the verifier rejects')
  expect(searchLog([artifacts[1]])).toBeNull()
})

it('counts new root causes of any severity for saturation only when saturationCounts says so', async () => {
  const { RESEARCH_DELTA_ANY_SEVERITY } = await import('../src/prompts.js')
  const plain = compileExperimentConfig(example).definition
  expect(plain).not.toHaveProperty('saturationCounts')
  expect(canonicalJson(compileExperimentConfig(config({ saturationCounts: 'high-critical' })).definition)).toBe(canonicalJson(plain))
  const any = compileExperimentConfig(config({ saturationCounts: 'any-severity' })).definition
  const task = discoveryTasks(any)[1][0]
  const render = (definition: any) => renderTaskPrompt({ definition, task, stageKind: 'discovery', visibleArtifacts: [], deadline: 'fixed' } as any)
  expect(render(any)).toContain(RESEARCH_DELTA_ANY_SEVERITY)
  expect(render(plain)).not.toContain(RESEARCH_DELTA_ANY_SEVERITY)
  expect(() => compileExperimentConfig(config({ saturationCounts: 'medium' }))).toThrow('saturationCounts')
})

it('gives negative review a time budget only when negativeReviewTimeBudgetMinutes is set', () => {
  const plain = compileExperimentConfig(example).definition
  expect(plain).not.toHaveProperty('negativeReviewTimeBudgetMinutes')
  const budgeted = compileExperimentConfig(config({ negativeReviewTimeBudgetMinutes: 60 })).definition
  const review = (definition: any) => definition.stages.find((stage: any) => stage.kind === 'negative-review')
    .waves.flatMap((wave: any) => wave.tasks).find((task: any) => task.promptKind === 'negative-review')
  const render = (definition: any) => renderTaskPrompt({ definition, task: review(definition), stageKind: 'negative-review',
    visibleArtifacts: [], deadline: 'fixed' } as any)
  expect(render(budgeted)).toContain('Time budget: about 60 minutes for this review.')
  expect(render(budgeted)).toContain('"Not reviewed (time budget):"')
  expect(render(plain)).not.toContain('Time budget: about')
  expect(() => compileExperimentConfig(config({ negativeReviewTimeBudgetMinutes: 2 }))).toThrow('negativeReviewTimeBudgetMinutes')
})
