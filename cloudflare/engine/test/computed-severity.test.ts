import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import manifest from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import {
  computeSeverity, computedSeverityMarkdown, referenceSeverities, reportItemReferences, reportSeverityIssues, writtenSeverity,
} from '../src/computed-severity.js'
import type { ArtifactRecord, ExperimentDefinition, ProtocolMetadata, SeverityFacts, TaskDefinition, VerificationOutcome } from '../src/contracts.js'
import { DEFAULT_COMPUTED_SEVERITY_REPORT, DEFAULT_SEVERITY_FACTS } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { verificationAssignments } from '../src/protocol-transforms.js'
import { writeAccepted } from '../src/accepted-mounts.js'
import { COMPUTED_SEVERITY_PATH } from '../src/computed-severity.js'
import { readSubmission, SUBMISSION_PATH, submissionTemplate } from '../src/submission.js'
import { validateReleasePackage } from '../src/validation.js'
import { canonicalJson } from '../src/canonical.js'
import { checkSubmissionFiles, parseSubmitCheckContext, submitCheckContext } from '../src/submission-check.js'

// Item 44: the verifier answers fact questions; a fixed table, not a model, sets each report item's severity.
const facts = (fields: Partial<SeverityFacts> = {}): SeverityFacts => ({ inBaseVersion: 'no', reachableInDeployment: 'yes',
  whoCanTrigger: 'anyone', documentedAsIntended: 'no', impact: 'stolen-funds', loss: 'moderate', conditions: 'realistic',
  adminRecoverable: 'no', evidence: 'src/Vault.sol:42 pays the full amount; the test in test/Vault.t.sol shows it', ...fields })
const outcome = (reference: string, fields: Partial<SeverityFacts> = {}, behavior: VerificationOutcome['behavior'] = 'reproduced'): VerificationOutcome => ({
  reference, observationIds: [`OBS-${reference}`], behavior, exploitability: 'supported', evidenceMethod: 'fresh-execution',
  evidence: 'reran the test', severityFacts: facts(fields) })

describe('the severity table', () => {
  it('follows loss, conditions and recovery for funds', () => {
    expect(computeSeverity(facts({ loss: 'large', conditions: 'none' }))).toEqual({ severity: 'Critical' })
    expect(computeSeverity(facts({ loss: 'large', conditions: 'none', impact: 'locked-funds' }))).toEqual({ severity: 'High' })
    expect(computeSeverity(facts())).toEqual({ severity: 'High' })
    expect(computeSeverity(facts({ loss: 'small' }))).toEqual({ severity: 'Medium' })
    expect(computeSeverity(facts({ conditions: 'rare' }))).toEqual({ severity: 'Low' })
    expect(computeSeverity(facts({ adminRecoverable: 'yes' }))).toEqual({ severity: 'Low' })
    expect(computeSeverity(facts({ loss: 'negligible' }))).toEqual({ severity: 'Low' })
    expect(computeSeverity(facts({ loss: 'none' }))).toEqual({ severity: 'Informational' })
  })

  it('rates broken functions, disruption, stray funds and records', () => {
    expect(computeSeverity(facts({ impact: 'unusable' }))).toEqual({ severity: 'Medium' })
    expect(computeSeverity(facts({ impact: 'unusable', adminRecoverable: 'yes' }))).toEqual({ severity: 'Low' })
    expect(computeSeverity(facts({ impact: 'disruption' }))).toEqual({ severity: 'Low' })
    // Leftover funds stay Low whatever their size: earlier runs rated these sweeps High.
    expect(computeSeverity(facts({ impact: 'leftover-funds', loss: 'large', conditions: 'none' }))).toEqual({ severity: 'Low' })
    expect(computeSeverity(facts({ impact: 'wrong-record' }))).toEqual({ severity: 'Informational' })
  })

  it('excludes pre-existing, hypothetical, intended, trusted-role and own-mistake issues first', () => {
    const excluded = (fields: Partial<SeverityFacts>) => (computeSeverity(facts({ loss: 'large', conditions: 'none', ...fields })) as { excluded: string }).excluded
    expect(excluded({ inBaseVersion: 'yes' })).toMatch(/^pre-existing/)
    expect(excluded({ reachableInDeployment: 'no' })).toMatch(/^hypothetical/)
    expect(excluded({ documentedAsIntended: 'yes' })).toBe('documented as intended')
    expect(excluded({ whoCanTrigger: 'privileged-role' })).toBe('needs a privileged role')
    expect(excluded({ whoCanTrigger: 'only-the-victim' })).toMatch(/victim's own action/)
  })

  it('takes the highest reproduced pair per reference and ignores unreproduced ones', () => {
    const verdicts = referenceSeverities([outcome('C-1', { loss: 'small' }), outcome('C-1'), outcome('C-2', { inBaseVersion: 'yes' }),
      outcome('C-3', { loss: 'large', conditions: 'none' }, 'unresolved')])
    expect(verdicts.get('C-1')).toEqual({ severity: 'High' })
    expect(verdicts.get('C-2')).toMatchObject({ excluded: expect.stringMatching(/^pre-existing/) })
    expect(verdicts.has('C-3')).toBe(false)
    const table = computedSeverityMarkdown([outcome('C-1'), outcome('C-2', { inBaseVersion: 'yes' }), outcome('C-3', {}, 'not-reproduced')])
    expect(table).toContain('| C-1 | High |')
    expect(table).toContain('| C-2 | Not reported: pre-existing')
    expect(table).toContain('Not reproduced, so no computed severity: C-3.')
  })
})

describe('the reporter must use the computed severity', () => {
  const outcomes = [outcome('C-1'), outcome('C-2', { impact: 'leftover-funds' }), outcome('REF-OPEN-3', { loss: 'small' }),
    outcome('C-4', { reachableInDeployment: 'no' })]
  it('reads references from the heading before its title and severity words as written', () => {
    const known = new Set(['C-1', 'C-2', 'REF-OPEN-3'])
    expect(reportItemReferences('## Report item C-2 and REF-OPEN-3: sweep drains C-1 funds', known)).toEqual(['C-2', 'REF-OPEN-3'])
    expect(writtenSeverity('Severity: **High**')).toBe('High')
    expect(writtenSeverity('**Severity:** Info')).toBe('Informational')
    expect(writtenSeverity('Severity: severe')).toBeNull()
  })

  it('accepts matching lines and names each mismatch and each excluded item', () => {
    const good = '# Report\n\n## Report item C-1: theft\nSeverity: High\n\n## Report item C-2 and REF-OPEN-3\nSeverity: Medium\n\n## Not reported\nC-4: hypothetical\n'
    expect(reportSeverityIssues(good, outcomes)).toEqual([])
    const bad = '## Report item C-1\nSeverity: Critical\n\n## Report item C-2\nText without a severity line.\n\n## Report item C-4\nSeverity: High\n'
    expect(reportSeverityIssues(bad, outcomes)).toEqual([
      '## Report item C-1: its Severity line must say High, the computed severity (computed-severity.md), not Critical',
      '## Report item C-2: its Severity line must say Low, the computed severity (computed-severity.md)',
      expect.stringMatching(/^## Report item C-4: not reportable by the verifier's facts \(C-4: hypothetical.*list it under "Not reported" instead$/),
    ])
  })
})

describe('computedSeverity in a release', () => {
  const config = (fields: Record<string, unknown> = {}) => ({ ...structuredClone(manifest), id: 'computed-severity', ...fields })
  const tasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))
  const byKind = (definition: ExperimentDefinition, kind: TaskDefinition['promptKind']) => tasks(definition).find(task => task.promptKind === kind)!

  it('is opt-in and marks only the verifier and the reporter', () => {
    const plain = compile(config(), prompts)
    expect(compile(config({ computedSeverity: false }), prompts)).toEqual(plain)
    expect(tasks(plain.definition).some(task => task.computedSeverity !== undefined)).toBe(false)
    const { definition } = compile(config({ computedSeverity: true }), prompts)
    expect(tasks(definition).filter(task => task.computedSeverity === true).map(task => task.promptKind).sort()).toEqual(['reporting', 'verification'])
    expect(definition.prompts).toMatchObject({ severityFacts: DEFAULT_SEVERITY_FACTS, computedSeverityReport: DEFAULT_COMPUTED_SEVERITY_REPORT })
    const deadline = '2026-11-25T00:00:00.000Z'
    expect(renderTaskPrompt({ definition, task: byKind(definition, 'verification'), visibleArtifacts: [], deadline }))
      .toContain('Severity is computed from facts, not chosen.')
    const report = renderTaskPrompt({ definition, task: byKind(definition, 'reporting'), visibleArtifacts: [], deadline })
    expect(report).toContain('/workspace/results/computed-severity.md')
    expect(report).not.toContain(definition.prompts.reportSeverity!)
    expect(() => compile(config({ computedSeverity: true, stages: ['discovery', 'synthesis'], stageModelPools: { synthesis: 'luna' } }), prompts))
      .toThrow('requires the verification and reporting stages')
    const partial = structuredClone(compile(config({ computedSeverity: true }), prompts))
    delete byKind(partial.definition, 'reporting').computedSeverity
    expect(() => validateReleasePackage(partial)).toThrow('computedSeverity is sealed exactly')
  })

  it('requires the facts in every verification outcome and keeps them in the protocol', async () => {
    const { definition } = compile(config({ computedSeverity: true }), prompts)
    const verifier = byKind(definition, 'verification')
    const artifact = (taskId: string, protocol: ProtocolMetadata) => ({ id: taskId, taskId, stageId: 'fixture', waveId: 'fixture',
      model: 'fixture', provider: 'fixture', actorId: taskId, status: 'accepted', contentDigest: taskId.padEnd(64, 'a'), protocol }) as ArtifactRecord
    const artifacts = [artifact('research', { research: { role: 'researcher', buildsOn: 'none', materialHighCriticalDelta: true,
      observations: [{ id: 'OBS-A1', statement: 'withdraw pays too much', conditions: [], consequence: 'loss', evidence: ['src/Vault.sol:1'] }] } }),
    artifact('synthesizer', { synthesisDispositions: [{ id: 'OBS-A1', disposition: 'candidate', reference: 'C-1', rationale: 'one defect' }],
      retainedReferences: ['C-1'] })]
    const template = JSON.parse((await submissionTemplate(verifier, artifacts))!)
    expect(template.outcomes[0].severityFacts).toMatchObject({ impact: '', loss: '', evidence: '' })
    const [assignment] = verificationAssignments(artifacts)
    const row = { reference: assignment!.reference, observationIds: assignment!.observationIds, behavior: 'reproduced',
      exploitability: 'supported', evidenceMethod: 'fresh-execution', evidence: 'reran test/Vault.t.sol' }
    const read = (body: object) => readSubmission(verifier, { [SUBMISSION_PATH]: JSON.stringify({ complete: true, outcomes: [body] }) }, artifacts)
    expect((await read(row)).issues).toEqual(expect.arrayContaining([expect.stringMatching(/severityFacts/)]))
    expect((await read({ ...row, severityFacts: { ...facts(), loss: 'huge' } })).issues)
      .toContain('submission.outcomes[0].severityFacts.loss must be one of large, moderate, small, negligible, none')
    const accepted = await read({ ...row, severityFacts: facts() })
    expect(accepted.issues).toEqual([])
    expect(accepted.protocol.verificationOutcomes![0]!.severityFacts).toEqual(facts())
    // ack3-submit in the container reads the same rule from its context, so the two checks agree.
    const context = parseSubmitCheckContext(canonicalJson(submitCheckContext(verifier, verifier.output.requiredFiles, artifacts, undefined)))
    expect(context.task.computedSeverity).toBe(true)
    const tree = { lineCount: async () => 10, named: async () => [], topLevel: async () => true }
    const inContainer = async (body: object) => (await checkSubmissionFiles(context,
      { [SUBMISSION_PATH]: JSON.stringify({ complete: true, outcomes: [body] }) }, tree)).join('\n')
    expect(await inContainer(row)).toContain('missing: severityFacts')
    expect(await inContainer({ ...row, severityFacts: facts() })).not.toContain('severityFacts')
  })
  it('writes the computed table into the reporter\'s workspace', async () => {
    const { definition } = compile(config({ computedSeverity: true }), prompts)
    const verification = { id: 'verifier', taskId: 'verifier', stageId: 'verification', waveId: 'all-eligible-references',
      model: 'fixture', provider: 'fixture', actorId: 'verifier', status: 'accepted', contentDigest: 'v'.padEnd(64, 'a'),
      files: ['verification.md'], protocol: { verificationOutcomes: [outcome('C-1'), outcome('C-2', { inBaseVersion: 'yes' })] } } as unknown as ArtifactRecord
    const written = new Map<string, string>()
    const sandbox = { async exec() {}, async mkdir() {}, async writeFile(path: string, content: string) { written.set(path, content) } }
    await writeAccepted(sandbox, { task: byKind(definition, 'reporting'), visibleArtifacts: [verification] },
      { async read() { return { 'verification.md': 'verified' } } })
    expect(written.get(COMPUTED_SEVERITY_PATH)).toContain('| C-1 | High |')
    expect(written.get(COMPUTED_SEVERITY_PATH)).toContain('| C-2 | Not reported: pre-existing')
    const plain = compile(config(), prompts).definition
    written.clear()
    await writeAccepted(sandbox, { task: byKind(plain, 'reporting'), visibleArtifacts: [verification] },
      { async read() { return { 'verification.md': 'verified' } } })
    expect(written.has(COMPUTED_SEVERITY_PATH)).toBe(false)
  })
})
