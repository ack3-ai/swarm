import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { DEFAULT_REPORT_SEVERITY } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { validateExperiment } from '../src/validation.js'

// Feature: each report item states its severity on one labelled line, so exports can count by severity.
const deadline = '2026-11-17T00:00:00.000Z'
const plain = compile(document, prompts).definition
const searching = compile({ ...document, forceSearch: true, nativeSearch: {} }, prompts).definition
const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage =>
  stage.waves.flatMap(wave => wave.tasks.map(task => ({ task, stageKind: stage.kind }))))
const render = (definition: ExperimentDefinition, task: TaskDefinition, stageKind: string,
  diagnostics?: readonly string[], formatRepairOnly?: boolean) => renderTaskPrompt({ definition, task,
  stageKind: stageKind as never, visibleArtifacts: [], deadline,
  ...(diagnostics === undefined ? {} : { diagnostics }), ...(formatRepairOnly === undefined ? {} : { formatRepairOnly }) })
const reporter = (definition: ExperimentDefinition) => tasks(definition).find(entry => entry.task.promptKind === 'reporting')!
const corrections = [[['finding-draft.md is missing'], true], [['researchQueries missing'], true], [['finding-draft.md is missing'], false]] as const
const count = (text: string, part: string) => text.split(part).length - 1

describe('report severity instruction', () => {
  it('asks for one Severity line under each report item, on a fixed scale, only in the Markdown report', () => {
    expect(DEFAULT_REPORT_SEVERITY).toContain('"## Report item"')
    expect(DEFAULT_REPORT_SEVERITY).toContain('"Severity:"')
    expect(DEFAULT_REPORT_SEVERITY).toContain('Critical, High, Medium, Low or Informational')
    expect(DEFAULT_REPORT_SEVERITY).toContain('not in the JSON hand-off')
  })

  it('is sealed in every newly compiled release, and a prompt file may replace it', () => {
    for (const definition of [plain, searching]) expect(definition.prompts.reportSeverity).toBe(DEFAULT_REPORT_SEVERITY)
    const custom = compile(document, { ...prompts, instructions: { reportSeverity: 'Severity: rate each item.' } }).definition
    expect(custom.prompts.reportSeverity).toBe('Severity: rate each item.')
    expect(() => compile(document, { ...prompts, instructions: { reportSeverity: ' ' } }))
      .toThrow('instruction reportSeverity must be non-empty text')
    expect(() => validateExperiment({ ...plain, prompts: { ...plain.prompts, reportSeverity: ' ' } }))
      .toThrow('reportSeverity must be non-empty text')
  })

  it('reaches the reporter once, in its first prompt and in every correction, and no other task', () => {
    for (const definition of [plain, searching]) {
      for (const { task, stageKind } of tasks(definition)) {
        const prompt = render(definition, task, stageKind)
        expect(count(prompt, DEFAULT_REPORT_SEVERITY)).toBe(task.promptKind === 'reporting' ? 1 : 0)
        if (task.providerClass === 'deterministic') continue
        for (const [diagnostics, formatRepairOnly] of corrections) {
          expect(count(render(definition, task, stageKind, diagnostics, formatRepairOnly), DEFAULT_REPORT_SEVERITY))
            .toBe(task.promptKind === 'reporting' ? 1 : 0)
        }
      }
    }
  })

  it('is its own key: a prompt file that replaces the reporting instructions still gets it', () => {
    const custom = compile(document, { ...prompts, instructions: { reportingInstructions: 'Write finding-draft.md with one heading per item.' } }).definition
    const { task, stageKind } = reporter(custom)
    const prompt = render(custom, task, stageKind)
    expect(prompt).toContain('Write finding-draft.md with one heading per item.')
    expect(count(prompt, DEFAULT_REPORT_SEVERITY)).toBe(1)
  })

  it('is optional: a release sealed without it validates and renders exactly as before', () => {
    const { reportSeverity: _sealed, ...older } = plain.prompts
    const definition = { ...plain, prompts: older }
    expect(() => validateExperiment(definition)).not.toThrow()
    for (const { task, stageKind } of tasks(plain)) {
      const strip = (text: string) => text.replace(`\n\n${DEFAULT_REPORT_SEVERITY}`, '').replace(`\n${DEFAULT_REPORT_SEVERITY}`, '')
      expect(render(definition, task, stageKind)).toBe(strip(render(plain, task, stageKind)))
      if (task.providerClass === 'deterministic') continue
      for (const [diagnostics, formatRepairOnly] of corrections) {
        expect(render(definition, task, stageKind, diagnostics, formatRepairOnly))
          .toBe(strip(render(plain, task, stageKind, diagnostics, formatRepairOnly)))
      }
    }
  })
})
