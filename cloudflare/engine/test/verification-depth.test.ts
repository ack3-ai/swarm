import { expect, it } from 'vitest'
import example from '../../../docs/examples/audit.json' with { type: 'json' }
import { compileExperimentConfig } from './support/compile-config.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { validateExperiment } from '../src/validation.js'
import { canonicalJson } from '../src/canonical.js'

const config = (extra: Record<string, unknown>) => ({ ...example, ...extra })
const verifier = (definition: any) => definition.stages.find((stage: any) => stage.kind === 'verification')
  .waves.flatMap((wave: any) => wave.tasks).find((task: any) => task.promptKind === 'verification')
const render = (definition: any) => renderTaskPrompt({ definition, task: verifier(definition), stageKind: 'verification',
  visibleArtifacts: [], deadline: 'fixed' } as any)

it('leaves releases without the verification options exactly as before', () => {
  const plain = compileExperimentConfig(example).definition
  expect(plain).not.toHaveProperty('verificationTopReferences')
  expect(plain).not.toHaveProperty('verificationTimeBudgetMinutes')
  expect(render(plain)).not.toContain('Depth before breadth')
  expect(render(plain)).not.toContain('Time budget: about')
})

it('tells the verifier to test its top references first and to label what the time budget left unchecked', () => {
  const definition = compileExperimentConfig(config({ verificationTopReferences: 8, verificationTimeBudgetMinutes: 240 })).definition
  expect(definition).toMatchObject({ verificationTopReferences: 8, verificationTimeBudgetMinutes: 240 })
  const prompt = render(definition)
  expect(prompt).toContain('Give the top 8 a real test each before you look at the rest')
  expect(prompt).toContain('Time budget: about 240 minutes for verification.')
  expect(prompt).toContain('"Not checked (time budget):"')
  // Each option works on its own.
  const topOnly = render(compileExperimentConfig(config({ verificationTopReferences: 3 })).definition)
  expect(topOnly).toContain('Give the top 3 a real test each')
  expect(topOnly).not.toContain('Time budget: about')
  const budgetOnly = render(compileExperimentConfig(config({ verificationTimeBudgetMinutes: 30 })).definition)
  expect(budgetOnly).toContain('Time budget: about 30 minutes for verification.')
  expect(budgetOnly).not.toContain('Depth before breadth')
})

it('ranks by severity first and asks for a mock instead of skipping a severe reference', () => {
  const definition = compileExperimentConfig(config({ verificationTopReferences: 6 })).definition
  const prompt = render(definition)
  expect(prompt).toContain('rank the assigned references by likely severity first (Critical, then High, then Medium')
  expect(prompt).toContain('Give the top\n6'.replace('\n', ' '))
  expect(prompt).toContain('never skip a severe reference because its test needs a mock')
  // A release sealed before the text existed renders the earlier wording exactly.
  const older = structuredClone(definition)
  delete older.prompts.verificationDepth
  expect(render(older)).toContain('Depth before breadth: rank the assigned references by likely severity, then by how directly')
  expect(() => validateExperiment(older)).not.toThrow()
  const stray = structuredClone(compileExperimentConfig(example).definition)
  stray.prompts.verificationDepth = 'Top {{TOP}}.'
  expect(() => validateExperiment(stray)).toThrow('verificationDepth is sealed only with verificationTopReferences')
})

it('refuses out-of-range values and a sealed value without a verification stage', () => {
  for (const extra of [{ verificationTopReferences: 0 }, { verificationTopReferences: 101 }, { verificationTopReferences: 2.5 }]) {
    expect(() => compileExperimentConfig(config(extra))).toThrow('verificationTopReferences')
  }
  for (const extra of [{ verificationTimeBudgetMinutes: 4 }, { verificationTimeBudgetMinutes: 1441 }]) {
    expect(() => compileExperimentConfig(config(extra))).toThrow('verificationTimeBudgetMinutes')
  }
  const stages = (example as any).stages.filter((stage: string) => !['verification', 'reporting'].includes(stage))
  expect(() => compileExperimentConfig(config({ stages, verificationTopReferences: 5 }))).toThrow('require verification')
  const tampered = structuredClone(compileExperimentConfig(example).definition) as any
  tampered.verificationTimeBudgetMinutes = 3
  expect(() => validateExperiment(tampered)).toThrow('verificationTimeBudgetMinutes')
  expect(canonicalJson(compileExperimentConfig(config({})).definition)).toBe(canonicalJson(compileExperimentConfig(example).definition))
})
