import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { acceptedMountMode, writeAccepted } from '../src/accepted-mounts.js'
import { canonicalJson, sha256 } from '../src/canonical.js'
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ArtifactRecord, ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { DEFAULT_COVERAGE_GAP_HUNTER, SYNTHESIS_SUMMARY_DIRECTORY } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { validateReleasePackage } from '../src/validation.js'

// Feature: coverageMode "gap-hunter": the coverage task reads synthesis's summary and hunts for what discovery missed.
function manifest(fields: Record<string, unknown> = {}): any {
  return { ...structuredClone(document), id: 'gap-hunter', ...fields }
}
const challenge = (definition: ExperimentDefinition): TaskDefinition => definition.stages.find(stage => stage.kind === 'coverage')!
  .waves[0]!.tasks[0]!

describe('coverage gap hunter', () => {
  it('is opt-in: without coverageMode, or with "blind", the release is unchanged', () => {
    const plain = compile(manifest(), prompts)
    expect(canonicalJson(compile(manifest({ coverageMode: 'blind' }), prompts))).toBe(canonicalJson(plain))
    expect(challenge(plain.definition).visibility).toBe('none')
    expect(plain.definition.prompts.coverageGapHunter).toBeUndefined()
    expect(acceptedMountMode(challenge(plain.definition))).toBe('none')
  })

  it('lets the coverage task see accepted work, of which only synthesis\'s summary is mounted', () => {
    const release = compile(manifest({ coverageMode: 'gap-hunter' }), prompts)
    const task = challenge(release.definition)
    expect(task.visibility).toBe('all-accepted')
    expect(release.definition.prompts.coverageGapHunter).toBe(DEFAULT_COVERAGE_GAP_HUNTER)
    expect(acceptedMountMode(task)).toBe('synthesis-summary')
    // A prompt file may reword it.
    const reworded = compile(manifest({ coverageMode: 'gap-hunter' }),
      { ...prompts, instructions: { ...(prompts as any).instructions, coverageGapHunter: 'Hunt only outside candidates.md.' } })
    expect(reworded.definition.prompts.coverageGapHunter).toBe('Hunt only outside candidates.md.')
  })

  it('rejects an unknown mode, a gap hunter without a coverage stage, and a sealed instruction without a gap hunter', () => {
    expect(() => compile(manifest({ coverageMode: 'open' }), prompts)).toThrow('coverageMode must be')
    expect(() => compile(manifest({ coverageMode: 'gap-hunter', stages: ['discovery', 'synthesis', 'verification', 'reporting'],
      stageModelPools: { synthesis: 'luna', verification: 'luna', reporting: 'luna' } }), prompts))
      .toThrow('requires the synthesis and coverage stages')
    const body = structuredClone(compile(manifest(), prompts))
    body.definition.prompts.coverageGapHunter = 'stray'
    expect(() => validateReleasePackage(body)).toThrow('coverageGapHunter is sealed exactly')
    const blindHunter = structuredClone(compile(manifest({ coverageMode: 'gap-hunter' }), prompts))
    delete blindHunter.definition.prompts.coverageGapHunter
    expect(() => validateReleasePackage(blindHunter)).toThrow('coverageGapHunter is sealed exactly')
  })

  it('tells the gap hunter where the summary is', () => {
    const release = compile(manifest({ coverageMode: 'gap-hunter' }), prompts)
    const prompt = renderTaskPrompt({ definition: release.definition, task: challenge(release.definition), visibleArtifacts: [],
      deadline: '2026-11-25T00:00:00.000Z' })
    expect(prompt).toContain(`${SYNTHESIS_SUMMARY_DIRECTORY}/candidates.md`)
    expect(prompt).toContain('Do not re-test or re-report those candidates.')
    const blind = compile(manifest(), prompts)
    expect(renderTaskPrompt({ definition: blind.definition, task: challenge(blind.definition), visibleArtifacts: [],
      deadline: '2026-11-25T00:00:00.000Z' })).not.toContain(SYNTHESIS_SUMMARY_DIRECTORY)
  })

  it('mounts only candidates, coverage and frontier from the one accepted synthesis', async () => {
    const task = challenge(compile(manifest({ coverageMode: 'gap-hunter' }), prompts).definition)
    const synthesisFiles: Record<string, string> = { 'threat-model.md': 'threats', 'coverage.md': 'covered: vault',
      'candidates.md': '## C-1 overflow', 'frontier.md': 'open: bank fees', 'observation-ledger.md': 'ledger' }
    const record = async (stageId: string, taskId: string, files: Record<string, string>): Promise<ArtifactRecord> => {
      const contentDigest = await sha256(canonicalJson(files))
      return { id: `${stageId}/${taskId}/${contentDigest}`, stageId, waveId: stageId, taskId, status: 'accepted', actorId: 'synthetic',
        provider: 'synthetic', model: 'synthetic', promptDigest: 'a'.repeat(64), contentDigest, uri: `fixture://${contentDigest}`,
        files: Object.keys(files), assertions: [], protocol: {}, usage: { modelCalls: 1, inputTokens: 1, outputTokens: 1, costUsd: 0 } }
    }
    const synthesis = await record('synthesis', 'synthesizer', synthesisFiles)
    const research = await record('discovery', 'pool-luna-wave-0-research-1', { 'waves/wave-0/research-1.md': 'full research' })
    const contents = new Map([[synthesis, synthesisFiles], [research, { 'waves/wave-0/research-1.md': 'full research' }]])
    const written = new Map<string, string>()
    const sandbox = { async exec() {}, async mkdir() {}, async writeFile(path: string, content: string) { written.set(path, content) } }
    await writeAccepted(sandbox, { task, visibleArtifacts: [research, synthesis] }, { async read(value) { return contents.get(value)! } })
    expect([...written.keys()].sort()).toEqual(['candidates.md', 'coverage.md', 'frontier.md']
      .map(name => `${SYNTHESIS_SUMMARY_DIRECTORY}/${name}`))
    expect(written.get(`${SYNTHESIS_SUMMARY_DIRECTORY}/frontier.md`)).toBe('open: bank fees')
    await expect(writeAccepted(sandbox, { task, visibleArtifacts: [research] }, { async read(value) { return contents.get(value)! } }))
      .rejects.toThrow('exactly one accepted synthesis')
  })
})
