import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { DEFAULT_HANDOFF_PREFILLED } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { SUBMISSION_PATH } from '../src/submission.js'
import { validateExperiment } from '../src/validation.js'

// Feature: later stages start with a pre-filled hand-off file (submissionTemplate); the first prompt says so,
// so agents fill in that file instead of writing a new one from scratch.
const deadline = '2026-11-17T00:00:00.000Z'
const plain = compile(document, prompts).definition
const searching = compile({ ...document, forceSearch: true, nativeSearch: {} }, prompts).definition
const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage =>
  stage.waves.flatMap(wave => wave.tasks.map(task => ({ task, stageKind: stage.kind }))))
const render = (definition: ExperimentDefinition, task: TaskDefinition, stageKind: string,
  diagnostics?: readonly string[], formatRepairOnly?: boolean) => renderTaskPrompt({ definition, task,
  stageKind: stageKind as never, visibleArtifacts: [], deadline,
  ...(diagnostics === undefined ? {} : { diagnostics }), ...(formatRepairOnly === undefined ? {} : { formatRepairOnly }) })
const rendered = (text: string) => text.replaceAll('{{SUBMISSION_FILE}}', `/workspace/results/${SUBMISSION_PATH}`)
const prefilledKinds = ['synthesis', 'negative-review', 'verification', 'reporting']
const corrections = [[['submission is missing'], true], [['researchQueries missing'], true], [['submission is missing'], false]] as const
const count = (text: string, part: string) => text.split(part).length - 1

describe('pre-filled hand-off instruction', () => {
  it('says the hand-off file is already pre-filled and asks to fill in its empty values, not to start a new file', () => {
    expect(DEFAULT_HANDOFF_PREFILLED).toContain('{{SUBMISSION_FILE}}')
    expect(DEFAULT_HANDOFF_PREFILLED).toContain('already pre-filled')
    expect(DEFAULT_HANDOFF_PREFILLED).toContain('Fill in')
    expect(DEFAULT_HANDOFF_PREFILLED).toContain('keep every entry')
  })

  it('is sealed in every newly compiled release, and a prompt file may replace it', () => {
    for (const definition of [plain, searching]) expect(definition.prompts.handoffPrefilled).toBe(DEFAULT_HANDOFF_PREFILLED)
    const custom = compile(document, { ...prompts, instructions: { handoffPrefilled: 'Edit {{SUBMISSION_FILE}} in place.' } }).definition
    expect(custom.prompts.handoffPrefilled).toBe('Edit {{SUBMISSION_FILE}} in place.')
    expect(() => compile(document, { ...prompts, instructions: { handoffPrefilled: ' ' } }))
      .toThrow('instruction handoffPrefilled must be non-empty text')
    expect(() => validateExperiment({ ...plain, prompts: { ...plain.prompts, handoffPrefilled: ' ' } }))
      .toThrow('handoffPrefilled must be non-empty text')
  })

  it('reaches only the first prompt of synthesis, negative review, verification and reporting, once, after the shape', () => {
    const seen = new Set<string>()
    for (const definition of [plain, searching]) {
      for (const { task, stageKind } of tasks(definition)) {
        const prompt = render(definition, task, stageKind)
        const expected = prefilledKinds.includes(task.promptKind) ? 1 : 0
        expect(count(prompt, rendered(DEFAULT_HANDOFF_PREFILLED)), `${task.promptKind}`).toBe(expected)
        if (expected === 1) {
          seen.add(task.promptKind)
          const intro = prompt.indexOf(`/workspace/results/${SUBMISSION_PATH}`)
          expect(prompt.indexOf(rendered(DEFAULT_HANDOFF_PREFILLED))).toBeGreaterThan(prompt.indexOf('\n', intro))
        }
        if (task.providerClass === 'deterministic') continue
        // A repair starts from the agent's own earlier output, not from the template.
        for (const [diagnostics, formatRepairOnly] of corrections) {
          expect(count(render(definition, task, stageKind, diagnostics, formatRepairOnly), rendered(DEFAULT_HANDOFF_PREFILLED))).toBe(0)
        }
      }
    }
    expect([...seen].toSorted()).toEqual(prefilledKinds.toSorted())
  })

  it('is its own key: a prompt file that replaces handoffIntro still gets it', () => {
    const custom = compile(document, { ...prompts, instructions: { handoffIntro: 'Write {{SUBMISSION_FILE}} as:' } }).definition
    const { task, stageKind } = tasks(custom).find(entry => entry.task.promptKind === 'synthesis')!
    const prompt = render(custom, task, stageKind)
    expect(prompt).toContain(`Write /workspace/results/${SUBMISSION_PATH} as:`)
    expect(count(prompt, rendered(DEFAULT_HANDOFF_PREFILLED))).toBe(1)
  })

  it('is optional: a release sealed without it validates and renders exactly as before', () => {
    const { handoffPrefilled: _sealed, ...older } = plain.prompts
    const definition = { ...plain, prompts: older }
    expect(() => validateExperiment(definition)).not.toThrow()
    for (const { task, stageKind } of tasks(plain)) {
      const strip = (text: string) => text.replace(`\n${rendered(DEFAULT_HANDOFF_PREFILLED)}`, '')
      expect(render(definition, task, stageKind)).toBe(strip(render(plain, task, stageKind)))
    }
  })
})
