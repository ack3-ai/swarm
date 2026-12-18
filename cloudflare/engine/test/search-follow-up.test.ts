import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { DEFAULT_SEARCH_FOLLOW_UP } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { validateExperiment } from '../src/validation.js'

// Feature: after a search, the agent writes what the results changed in its Markdown report.
const deadline = '2026-11-17T00:00:00.000Z'
const required = compile({ ...document, forceSearch: true, nativeSearch: {} }, prompts).definition
const optional = compile({ ...document, nativeSearch: {} }, prompts).definition
const noSearch = compile(document, prompts).definition
const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage =>
  stage.waves.flatMap(wave => wave.tasks.map(task => ({ task, stageKind: stage.kind }))))
const render = (definition: ExperimentDefinition, task: TaskDefinition, stageKind?: TaskDefinition['promptKind'] | string) =>
  renderTaskPrompt({ definition, task, stageKind: stageKind as never, visibleArtifacts: [], deadline })
const byKind = (definition: ExperimentDefinition, kind: TaskDefinition['promptKind']) =>
  tasks(definition).find(entry => entry.task.promptKind === kind)!

describe('search follow-up instruction', () => {
  it('asks for one labelled line in the Markdown report, not a new JSON field', () => {
    expect(DEFAULT_SEARCH_FOLLOW_UP).toContain('"Search follow-up:"')
    expect(DEFAULT_SEARCH_FOLLOW_UP).toContain('set aside, refute or narrow after a search')
    expect(DEFAULT_SEARCH_FOLLOW_UP).toContain('what you then checked or tested in the code because of them, or why nothing in them applied')
    expect(DEFAULT_SEARCH_FOLLOW_UP).toContain('not in the JSON hand-off')
    // Round 4: a verifier that made no search still wrote the line.
    expect(DEFAULT_SEARCH_FOLLOW_UP).toContain('Write no such line if you made no search.')
  })

  it('is sealed in every newly compiled release, and a prompt file may replace it', () => {
    for (const definition of [required, optional, noSearch]) expect(definition.prompts.searchFollowUp).toBe(DEFAULT_SEARCH_FOLLOW_UP)
    const custom = compile(document, { ...prompts, instructions: { searchFollowUp: 'Say what each search changed.' } }).definition
    expect(custom.prompts.searchFollowUp).toBe('Say what each search changed.')
    expect(() => compile(document, { ...prompts, instructions: { searchFollowUp: ' ' } }))
      .toThrow('instruction searchFollowUp must be non-empty text')
    expect(() => validateExperiment({ ...required, prompts: { ...required.prompts, searchFollowUp: ' ' } }))
      .toThrow('searchFollowUp must be non-empty text')
  })

  it('follows the search instructions of every internal model task with required or optional search', () => {
    for (const definition of [required, optional]) {
      const kinds = new Set<string>()
      for (const { task, stageKind } of tasks(definition)) {
        const prompt = render(definition, task, stageKind)
        if (task.providerClass === 'deterministic' || task.promptKind === 'reporting') {
          expect(prompt).not.toContain(DEFAULT_SEARCH_FOLLOW_UP)
          continue
        }
        expect(prompt.split(DEFAULT_SEARCH_FOLLOW_UP)).toHaveLength(2)
        expect(prompt).toContain(`${definition.prompts.searchPrivacy}\n${DEFAULT_SEARCH_FOLLOW_UP}\n`)
        kinds.add(task.promptKind)
      }
      expect([...kinds].toSorted()).toEqual(['coverage-challenge', 'negative-review', 'research', 'synthesis', 'verification'])
    }
    const research = byKind(required, 'research')
    expect(render(required, research.task, research.stageKind)).toContain(required.prompts.searchTriggerLeads)
  })

  it('never reaches the client report: the reporting prompt leaves it out, even with search on', () => {
    for (const definition of [required, optional]) {
      const reporter = byKind(definition, 'reporting')
      const prompt = render(definition, reporter.task, reporter.stageKind)
      expect(prompt).toContain(definition.prompts.searchPrivacy)
      expect(prompt).not.toContain(DEFAULT_SEARCH_FOLLOW_UP)
      expect(prompt).not.toContain('Search follow-up:')
      for (const diagnostics of [['finding-draft.md is missing'], ['researchQueries missing']]) {
        for (const formatRepairOnly of [false, true]) {
          expect(renderTaskPrompt({ definition, task: reporter.task, stageKind: 'reporting', visibleArtifacts: [], deadline,
            diagnostics, formatRepairOnly })).not.toContain('Search follow-up:')
        }
      }
    }
    const custom = compile({ ...document, nativeSearch: {} }, { ...prompts, instructions: { searchFollowUp: 'Search follow-up: always.' } }).definition
    const reporter = byKind(custom, 'reporting')
    expect(render(custom, reporter.task, reporter.stageKind)).not.toContain('Search follow-up:')
  })

  it('is left out without search, for recon and in output-only corrections', () => {
    for (const { task, stageKind } of tasks(noSearch)) expect(render(noSearch, task, stageKind)).not.toContain(DEFAULT_SEARCH_FOLLOW_UP)
    const recon = compile({ ...document, nativeSearch: {}, stages: ['recon', ...document.stages] }, prompts).definition
    const reconTask = byKind(recon, 'recon')
    expect(render(recon, reconTask.task, reconTask.stageKind)).not.toContain(DEFAULT_SEARCH_FOLLOW_UP)
    const research = byKind(required, 'research')
    expect(renderTaskPrompt({ definition: required, task: research.task, stageKind: 'discovery', visibleArtifacts: [], deadline,
      diagnostics: ['observations[0].id must be a local identifier'], formatRepairOnly: true })).not.toContain(DEFAULT_SEARCH_FOLLOW_UP)
  })

  it('is optional: a release sealed without it validates and renders exactly as before', () => {
    const { searchFollowUp: _sealed, ...older } = required.prompts
    const definition = { ...required, prompts: older }
    expect(() => validateExperiment(definition)).not.toThrow()
    for (const { task, stageKind } of tasks(required)) {
      expect(render(definition, task, stageKind)).toBe(render(required, task, stageKind).replace(`\n${DEFAULT_SEARCH_FOLLOW_UP}`, ''))
    }
  })
})
