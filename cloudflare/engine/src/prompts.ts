import { mandatorySearchRequirement } from './native-research.js'
import type {
  AgentRequest,
  ArtifactRecord,
  ExperimentDefinition,
  StageDefinition,
  StageKind,
  TaskDefinition,
  WaveDefinition,
  WaveReceipt,
} from './contracts.js'
import { sha256 } from './canonical.js'
import { verificationAssignments } from './protocol-transforms.js'
import { requiresSubmission, SUBMISSION_PATH } from './submission.js'
import { OUTPUT_FILE_MAX_BYTES, SUBMISSION_MAX_BYTES } from './output-limits.js'
import { researchEvidencePaths, researchIndexPath, researchIndexShortPath, researchPredecessor, SEARCH_LOG_PATH } from './accepted-mounts.js'
import { assignmentInstruction, isSteeringTask, steeringPrompt, steeringSynthesisInstruction } from './steering.js'
import { poolPromptView } from './pool-prompts.js'
import { lensInstruction } from './lenses.js'
import { isDiscoveryFrontierArtifact, RECON_FILE_MAX_BYTES, RECON_SEARCH_QUESTION, RECON_SUBMISSION_SHAPE, reconDiscoveryNote, reconPrompt, reconSearchInstruction } from './recon.js'

/** Shown to research tasks with submitCheck: what ack3-submit checks against the source. */
export const RESEARCH_SUBMIT_CHECK_HINT = 'In your research document, write each observation\'s ID next to its description, '
  + 'and in its evidence cite the source files you used, as path or path:LINE.'

/** Fill {{NAME}} placeholders literally. */
function fill(template: string, values: Readonly<Record<string, string>>): string {
  return Object.entries(values).reduce((text, [name, value]) => text.split(`{{${name}}}`).join(value), template)
}

function researchPrompt(definition: ExperimentDefinition, task: TaskDefinition, artifacts: readonly ArtifactRecord[]): string {
  const assignment = task.research
  if (assignment === undefined) throw new TypeError(`research task ${task.id} has no assignment`)
  // The steering pool's task judges the wave and writes the leads instead of researching (steering.ts).
  if (isSteeringTask(task)) {
    return steeringPrompt(definition, task, artifacts, { researchIndex: researchIndexPath, researchIndexShort: researchIndexShortPath })
  }
  const predecessor = researchPredecessor(definition, task, artifacts)
  const paths = predecessor === undefined ? undefined : researchEvidencePaths(predecessor)
  const peer = paths === undefined ? ''
    : `\nPeer evidence: ${paths.documents.join(', ')}\nPeer observations: ${paths.observations}`
  const leadInstruction = task.output.schema === 'ack3.research-delta.policy-v3'
    ? `\n${definition.prompts.researchLeadChecks}` : ''
  // Sealed only with keepPocs, so other releases render exactly as before.
  const pocInstruction = definition.prompts.pocCapture === undefined ? '' : `\n\n${definition.prompts.pocCapture}`
  // Sealed only with researchTimeBudgetMinutes, so other releases render exactly as before.
  const timeInstruction = definition.researchTimeBudgetMinutes === undefined || definition.prompts.timeBudget === undefined ? ''
    : `\n\n${fill(definition.prompts.timeBudget, { MINUTES: String(definition.researchTimeBudgetMinutes) })}`
  return `Task name: research-${assignment.researcher}
Wave: ${assignment.wave}
Role: security-researcher
Builds on: ${assignment.buildsOn}
Accepted research: ${researchIndexPath}${peer}
Output path: /workspace/results/waves/wave-${assignment.wave}/research-${assignment.researcher}.md
Lane scratch path: ${assignment.laneScratchPath}

Objective: ${definition.policy.outcome}
Protocol: /control/researcher-protocol.md
Target: /workspace/source${leadInstruction}${reconDiscoveryNote(definition)}${assignmentInstruction(definition, task, artifacts)}${pocInstruction}${timeInstruction}`
}

function coveragePrompt(definition: ExperimentDefinition, task: TaskDefinition, deadline: string): string {
  if (task.perspective === undefined || task.observationPrefix === undefined) {
    throw new TypeError(`coverage task ${task.id} lacks a perspective contract`)
  }
  const replica = task.providerClass === 'additive'
  const taskName = replica ? 'open-adversarial-replica' : `challenge-${task.perspective}`
  const sourceDirectory = replica ? '/workspace/source' : `/workspace/challenge-${task.perspective}`
  const outputFile = `${sourceDirectory}/.swarm/coverage-challenge.md`
  return `Task name: ${taskName}
Role: ${definition.prompts.securityResearcherRole}

${definition.prompts.assignmentPreamble}

Objective: ${definition.policy.outcome}

${fill(definition.prompts.coverageInstructions, { SOURCE_DIRECTORY: sourceDirectory, OUTPUT_FILE: outputFile,
    PERSPECTIVE: task.objective, OBSERVATION_PREFIX: task.observationPrefix, DEADLINE: deadline })}${
  task.visibility !== 'none' && definition.prompts.coverageGapHunter !== undefined ? `\n\n${definition.prompts.coverageGapHunter}` : ''}`
}

function negativeReviewPrompt(definition: ExperimentDefinition, task: TaskDefinition, deadline: string): string {
  const replica = task.providerClass === 'additive'
  const taskName = replica ? 'negative-disposition-review-replica' : 'disposition-reviewer'
  const sourceDirectory = replica ? '/workspace/source' : '/workspace/disposition-reviewer'
  const inputFile = replica
    ? '/input/negative-disposition-review-input.json'
    : '/workspace/results/negative-disposition-review-input.json'
  const outputFile = `/workspace/results/${task.output.requiredFiles.find(path => path.endsWith('.md'))!}`
  const viewInstruction = task.output.schema === 'ack3.negative-review.policy-v3'
    ? `\n\n${fill(definition.prompts.negativeReviewView, {
      VIEW_FILE: inputFile.replace('negative-disposition-review-input.json', 'negative-disposition-review-view.json') })}`
    : ''
  return `Task name: ${taskName}
Role: ${definition.prompts.verifierRole}

${definition.prompts.assignmentPreamble}

Objective: ${definition.policy.outcome}

${fill(definition.prompts.negativeReviewInstructions, { INPUT_FILE: inputFile, SOURCE_DIRECTORY: sourceDirectory,
    OUTPUT_FILE: outputFile, DEADLINE: deadline })}${viewInstruction}${negativeReviewBudget(definition)}`
}

/** Sealed only with negativeReviewTimeBudgetMinutes, so other releases render exactly as before. */
function negativeReviewBudget(definition: ExperimentDefinition): string {
  const minutes = definition.negativeReviewTimeBudgetMinutes
  if (minutes === undefined) return ''
  return `\n\nTime budget: about ${minutes} minutes for this review. Run \`ack3-time-left\` to see what is left. Review the `
    + 'items with the strongest evidence for a wrong refutation first. When it says to wrap up, review nothing new: give '
    + 'every item you did not review the decision "uphold" with a rationale that starts with "Not reviewed (time budget):", '
    + 'then finish the hand-off and submit.'
}

function synthesisPrompt(definition: ExperimentDefinition, artifacts: readonly ArtifactRecord[]): string {
  const leadInstruction = definition.stages.some(stage => stage.kind === 'discovery'
    && stage.waves.some(wave => wave.tasks.some(task => task.output.schema === 'ack3.research-delta.policy-v3')))
    ? `\n\n${definition.prompts.synthesisLeadChecks}` : ''
  return `Task name: synthesizer
Role: ${definition.prompts.securityResearcherRole}

Objective: ${definition.policy.outcome}

${definition.prompts.synthesisInstructions}${leadInstruction}${steeringSynthesisInstruction(definition, artifacts)}`
}

function verificationPrompt(definition: ExperimentDefinition, task: TaskDefinition, visibleArtifacts: readonly ArtifactRecord[]): string {
  return `Task name: verifier
Role: ${definition.prompts.verifierRole}

Objective: ${definition.policy.outcome}

${definition.prompts.verificationInstructions}

Frozen verification assignments (reference and eligible observation IDs):
${JSON.stringify(verificationAssignments(visibleArtifacts))}
${definition.prompts.verificationAssignments}${definition.prompts.pocReview === undefined ? '' : `\n\n${definition.prompts.pocReview}`}${
  task.computedSeverity === true && definition.prompts.severityFacts !== undefined ? `\n\n${definition.prompts.severityFacts}` : ''}${
  verificationDepth(definition)}`
}

/** Sealed only with verificationTopReferences or verificationTimeBudgetMinutes, so other releases render exactly as before. */
export function verificationDepth(definition: ExperimentDefinition): string {
  const top = definition.verificationTopReferences
  const minutes = definition.verificationTimeBudgetMinutes
  const parts: string[] = []
  if (top !== undefined && definition.prompts.verificationDepth !== undefined) {
    parts.push(fill(definition.prompts.verificationDepth, { TOP: String(top) }))
  } else if (top !== undefined) {
    // Releases sealed before verificationDepth keep this exact text.
    parts.push(`Depth before breadth: rank the assigned references by likely severity, then by how directly one test could `
      + `settle them. Give the top ${top} a real test each before you look at the rest: build the target (reuse a build `
      + 'that is already in the workspace), exercise the path the claim describes, with its input or tampering, and record '
      + 'fresh-execution with the command and its result. One test that settles a strong reference is worth more than '
      + 'a source reading of many. Check the other references after that, by reading the source if time is short.')
  }
  if (minutes !== undefined) {
    parts.push(`Time budget: about ${minutes} minutes for verification. Run \`ack3-time-left\` to see what is left. When it `
      + 'says to wrap up, start no new test: record every reference you have not checked with evidenceMethod '
      + '"not-attempted", behavior and exploitability "unresolved", and evidence that starts with "Not checked (time '
      + 'budget):", then finish verification.md and submit.')
  }
  return parts.map(part => `\n\n${part}`).join('')
}

function reportingPrompt(definition: ExperimentDefinition, task: TaskDefinition, artifacts: readonly ArtifactRecord[]): string {
  const assignments = task.output.schema === 'ack3.finding.policy-v4'
    ? `\n\nEligible report reference–observation pairs:\n${JSON.stringify(verificationAssignments(artifacts))}` : ''
  return `Task name: reporter
Role: ${definition.prompts.securityResearcherRole}

Objective: ${definition.policy.outcome}

${definition.prompts.reportingInstructions}${reportSeverity(definition, task, '\n')}${assignments}`
}

/** Sealed only in releases compiled after it was added, so older releases render exactly as before.
 * With computedSeverity the reporter uses the computed table instead of choosing. */
function reportSeverity(definition: ExperimentDefinition, task: TaskDefinition, separator: string): string {
  const text = task.computedSeverity === true ? definition.prompts.computedSeverityReport : definition.prompts.reportSeverity
  return text === undefined ? '' : `${separator}${text}`
}

// These stages start with a hand-off file that already lists every expected entry (submissionTemplate).
const PREFILLED_HANDOFF_KINDS: readonly TaskDefinition['promptKind'][] = ['synthesis', 'negative-review', 'verification', 'reporting']

function submissionInstruction(definition: ExperimentDefinition, task: TaskDefinition, searchRequired = false, firstPrompt = false): string {
  const text = definition.prompts
  if (!requiresSubmission(task)) return ''
  const steering = isSteeringTask(task)
  const shape = task.promptKind === 'recon' ? RECON_SUBMISSION_SHAPE
    : steering ? `{"complete":true,"materialHighCriticalDelta":false,"observations":[],${task.output.schema === 'ack3.research-delta.policy-v3'
      ? '"leadChecks":[],' : ''}"steering":{"newObservations":0,"repeats":0,"assignments":[{"pool":"...","lane":1,"kind":"gap","brief":"..."}],"covered":["..."]}}`
    : task.promptKind === 'research'
    ? task.output.schema === 'ack3.research-delta.policy-v3'
      ? '{"complete":true,"materialHighCriticalDelta":false,"observations":[{"id":"A1","statement":"...","conditions":[],"consequence":"...","evidence":["..."]}],"leadChecks":[{"observationId":"A1","claimConditions":["..."],"examinedConditions":[],"remainingUntestedConditions":["..."],"evidenceMethod":"not-attempted","conclusion":"unresolved","evidence":"..."}],"nextExperiment":"..."}'
      : '{"complete":true,"materialHighCriticalDelta":false,"observations":[{"id":"A1","statement":"...","conditions":[],"consequence":"...","evidence":["..."]}],"nextExperiment":"..."}'
    : task.promptKind === 'synthesis'
      ? '{"complete":true,"dispositions":[{"id":"OBS-...","disposition":"candidate","reference":"C-1","rationale":"..."}],"retainedReferences":["C-1"]}'
      : task.promptKind === 'coverage-challenge'
        ? `{"complete":true,"observations":[{"id":"${task.observationPrefix}-OBS-1","disposition":"candidate","reference":"REF-${task.observationPrefix}-1","rationale":"...","referenceEvidence":"..."}]}`
        : task.promptKind === 'negative-review'
          ? task.output.schema === 'ack3.negative-review.policy-v3'
            ? '{"complete":true,"decisions":[{"observationId":"...","reviewedPrimaryDisposition":"candidate","reviewedPrimaryReference":"C-1","action":"uphold","finalDisposition":"candidate","finalReference":"C-1","rationale":"..."}]}'
            : '{"complete":true,"decisions":[{"observationId":"...","action":"uphold","finalDisposition":"candidate","finalReference":"C-1","rationale":"..."}]}'
          : task.promptKind === 'verification'
            ? task.computedSeverity === true
              ? '{"complete":true,"outcomes":[{"reference":"...","behavior":"reproduced","exploitability":"supported","evidenceMethod":"fresh-execution","evidence":"...","severityFacts":{"inBaseVersion":"no","reachableInDeployment":"yes","whoCanTrigger":"anyone","documentedAsIntended":"no","impact":"stolen-funds","loss":"moderate","conditions":"realistic","adminRecoverable":"no","evidence":"..."}}]}'
              : '{"complete":true,"outcomes":[{"reference":"...","behavior":"reproduced","exploitability":"supported","evidenceMethod":"fresh-execution","evidence":"..."}]}'
            : '{"complete":true,"retainedReferences":["..."]}'
  const scopedShape = task.output.schema === 'ack3.verification.policy-v4'
    ? shape.replace('"reference":"..."', '"reference":"...","observationIds":["OBS-..."]')
    : task.output.schema === 'ack3.finding.policy-v4'
      ? '{"complete":true,"retainedReferences":["..."],"reportSections":[{"observationId":"OBS-...","reference":"C-1","section":"## Coverage and uncertainty"}]}'
      : shape
  const searchShape = searchRequired
    ? scopedShape.replace(/"(conclusion|disposition|finalDisposition|exploitability)":"[^"]+"/,
      '$&,"researchQueries":["..."]') : scopedShape
  const queryInstruction = searchRequired ? `\n${text.searchQueries}` : ''
  const referenceInstruction = task.promptKind === 'coverage-challenge'
    ? `\n${fill(text.coverageReferences, { OBSERVATION_PREFIX: task.observationPrefix ?? '' })}`
    : ''
  const evidenceMethodInstruction = task.promptKind === 'verification' ? `\n${text.verificationEvidenceMethod}`
    : task.promptKind === 'reporting' ? `\n${text.reportingEvidenceMethod}` : ''
  const reportSectionsInstruction = task.output.schema === 'ack3.finding.policy-v4' ? `\n${text.reportSections}` : ''
  const leadChecksV3 = task.output.schema === 'ack3.research-delta.policy-v3'
  // The steering task's own steps say what its hand-off holds (steering.ts).
  const nextExperimentInstruction = task.promptKind === 'research' && !steering
    ? `\n${leadChecksV3 ? `${text.researchLeadCheckRules} ` : ''}${text.nextExperiment}`
    : ''
  const leadReconciliationInstruction = task.promptKind === 'research' && leadChecksV3 && !steering
    ? `\n${text.leadReconciliation}` : ''
  // Sealed only in releases compiled after it was added, so older releases render exactly as before.
  const researchDeltaInstruction = task.promptKind !== 'research' || steering ? ''
    : definition.saturationCounts === 'any-severity' ? `\n${RESEARCH_DELTA_ANY_SEVERITY}`
      : text.researchDelta !== undefined ? `\n${text.researchDelta}` : ''
  // Only a fresh first prompt: a repair starts from the agent's own earlier output, not the template.
  // Releases sealed before handoffPrefilled existed render exactly as before.
  const prefilledInstruction = firstPrompt && text.handoffPrefilled !== undefined && PREFILLED_HANDOFF_KINDS.includes(task.promptKind)
    ? `\n${fill(text.handoffPrefilled, { SUBMISSION_FILE: `/workspace/results/${SUBMISSION_PATH}` })}` : ''
  return `

${fill(text.handoffIntro, { SUBMISSION_FILE: `/workspace/results/${SUBMISSION_PATH}` })}
${searchShape}${prefilledInstruction}${researchDeltaInstruction}${queryInstruction}${referenceInstruction}${evidenceMethodInstruction}${reportSectionsInstruction}${leadReconciliationInstruction}${nextExperimentInstruction}
${text.handoffClosing}
Output limits (UTF-8 bytes): each file at most ${task.promptKind === 'recon' ? RECON_FILE_MAX_BYTES : OUTPUT_FILE_MAX_BYTES}; ${SUBMISSION_PATH} at most ${SUBMISSION_MAX_BYTES}. Keep reasoning concise without dropping required observations, evidence, or dissent.${task.promptKind === 'synthesis' ? '\nCover every input observation exactly once. Allowed dispositions: candidate, refuted, unresolved. Every candidate or unresolved reference must appear in retainedReferences; refuted observations use reference none. Keep detailed evidence in the ledger and concise rationales in the structured submission.' : ''}`
}

function nativeSearchInstruction(definition: ExperimentDefinition, tool: string): string {
  return fill(definition.prompts.searchQuestion, { TOOL: tool })
}

export function needsSearchInvestigation(diagnostics: readonly string[]): boolean {
  return diagnostics.some(value => /\bresearchQueries\b|missing native search evidence|native search citation mismatch/.test(value))
}

/** The scope block that opens every scoped model prompt; the workspace also holds a copy. */
export function auditScopeHeader(definition: ExperimentDefinition, rules = true): string {
  return `Audit scope (also saved at ${auditScopePath}):\n${definition.policy.scope}\nEnd of audit scope.${rules ? `\n\n${definition.prompts.scopeRules}` : ''}`
}
export const auditScopePath = '/control/audit-scope.md'

/** saturationCounts 'any-severity': the same hand-off field, counting new root causes of every severity. */
export const RESEARCH_DELTA_ANY_SEVERITY = 'Set materialHighCriticalDelta to true when your observations include a new root cause of any '
  + 'severity, Low and Info included, that no accepted research already covers; otherwise set it to false. It decides '
  + 'whether discovery runs more waves, so a repeat, a variant of an accepted finding or a refuted lead does not count.'

/** Sealed only with searchLimits, so other releases render exactly as before. */
function searchBudget(definition: ExperimentDefinition): string {
  const limits = definition.searchLimits
  if (limits === undefined) return ''
  const fetches = limits.fetches === undefined ? '' : ` and ${limits.fetches} page ${limits.fetches === 1 ? 'fetch' : 'fetches'}`
  return `\nSearch budget: use at most ${limits.searches} web ${limits.searches === 1 ? 'search' : 'searches'}${fetches} in this task.`
    + ` Read ${SEARCH_LOG_PATH} first when it exists: it lists the searches accepted tasks already made and what they found. Do not repeat them.`
}

export function renderTaskPrompt(input: {
  definition: ExperimentDefinition
  task: TaskDefinition
  stageKind?: StageKind
  visibleArtifacts: readonly ArtifactRecord[]
  deadline: string
  diagnostics?: readonly string[]
  formatRepairOnly?: boolean
}): string {
  // A pool's own prompt texts replace the main ones for its tasks; without them the release renders as before.
  const { definition, task } = poolPromptView(input.definition, input.task, input.stageKind)
  const { deadline } = input
  const nativeSearchTool = task.providerClass === 'additive' ? 'mcp__exa__web_search_exa' : 'web_search_exa'
  const requirement = mandatorySearchRequirement(definition, task, input.stageKind)
  const text = definition.prompts
  const trigger = requirement === 'leads' ? text.searchTriggerLeads
    : requirement === 'narrowing' ? text.searchTriggerNarrowing
      : text.searchTriggerDismissal
  // searchFollowUp is absent from releases sealed before it existed, so they render exactly as before.
  // The reporter's draft becomes the client report, so its prompt never asks for the line.
  const searchFollowUp = text.searchFollowUp === undefined || task.promptKind === 'reporting' ? '' : `\n${text.searchFollowUp}`
  // The steering judge reads accepted research only: no web search text and no bug-hunting stage text.
  const steering = isSteeringTask(task)
  const search = task.providerClass === 'deterministic' || steering ? ''
    : task.promptKind === 'recon' ? reconSearchInstruction(definition, nativeSearchTool)
    : requirement !== undefined || definition.nativeSearch?.enabled === true
      ? `\n\n${requirement === undefined ? fill(text.searchOptional, { TOOL: nativeSearchTool })
        : `${trigger}, ${nativeSearchInstruction(definition, nativeSearchTool)}`}
${text.searchObjective}
${text.searchPrivacy}${searchFollowUp}${searchBudget(definition)}` : ''
  // Sealed only with submitCheck, so other releases render exactly as before.
  // Research also learns up front what ack3-submit's source-aware checks expect.
  const submitCheck = task.submitCheck === true && text.submitCheck !== undefined
    ? `\n\n${text.submitCheck}${task.promptKind === 'research' && !isSteeringTask(task) ? `\n${RESEARCH_SUBMIT_CHECK_HINT}` : ''}` : ''
  if (input.formatRepairOnly === true) {
    const diagnostics = input.diagnostics ?? []
    const correction = renderSameSessionOutputCorrection(definition, diagnostics, nativeSearchTool, task.promptKind)
    // The session already has the schema. Keep search repair focused on the security question.
    // The reporter keeps its Severity line through corrections; no other task gets it.
    const severity = task.promptKind === 'reporting' ? reportSeverity(definition, task, '\n\n') : ''
    return `${needsSearchInvestigation(diagnostics) ? correction : `${correction}${submissionInstruction(definition, task)}`}${severity}${submitCheck}`
  }
  let prompt: string
  switch (task.promptKind) {
    case 'recon': prompt = reconPrompt(definition); break
    case 'research': prompt = researchPrompt(definition, task, input.visibleArtifacts); break
    case 'coverage-challenge': prompt = coveragePrompt(definition, task, deadline); break
    case 'coverage-union': prompt = 'Deterministically union every accepted coverage observation with source provenance; preserve all rows and dissent.'; break
    case 'negative-review': prompt = negativeReviewPrompt(definition, task, deadline); break
    case 'review-union': prompt = 'Deterministically union every accepted negative-review decision with reviewer provenance; preserve all references and dissent.'; break
    case 'synthesis': prompt = synthesisPrompt(definition, input.visibleArtifacts); break
    case 'verification': prompt = verificationPrompt(definition, task, input.visibleArtifacts); break
    case 'reporting': prompt = reportingPrompt(definition, task, input.visibleArtifacts); break
    case 'final-seal': prompt = 'Deterministically seal finding.md with the exact final observation-custody register.'; break
    case 'preflight': prompt = fill(definition.prompts.preflightInstructions,
      { COMMIT: definition.target.commit, TREE: definition.target.tree }); break
  }
  const repair = input.diagnostics === undefined || input.diagnostics.length === 0
    ? ''
    : `\n\n${text.repairDiagnostics}\n${input.diagnostics.map(value => `- ${value}`).join('\n')}`
  const stageInstructions = task.providerClass === 'deterministic' || steering ? '' : `\n\nStage instructions:\n${definition.stagePrompts[(input.stageKind ?? definition.stages.find(stage => stage.waves.some(wave => wave.tasks.some(candidate => candidate.id === task.id)))?.kind) as import('./contracts.js').AuditStageKind]}`
  // Only a research task with a sealed lens gets one, after the stage text; others render as before.
  const lens = lensInstruction(definition, task)
  // Releases without a scope render exactly as before; their prompt digests are recorded. With
  // one, the scope comes first and a reminder last, where every model attends most.
  const scoped = task.providerClass !== 'deterministic' && definition.policy.scope !== undefined
  // Recon reads the scope as context; its bug-hunting rules do not apply to web research.
  const scopeHeader = scoped ? `${auditScopeHeader(definition, task.promptKind !== 'recon')}\n\n` : ''
  const scopeReminder = scoped && task.promptKind !== 'recon' ? `\n\n${text.scopeReminder}` : ''
  // Only a task whose pool has an advisor gets the advisor line; others render as before.
  const advisor = task.advisor === undefined || text.advisor === undefined ? ''
    : `\n\n${fill(text.advisor, { USES: String(task.advisor.maxUses) })}`
  return `${scopeHeader}${prompt}${stageInstructions}${lens}${search}${repair}${submissionInstruction(definition, task, requirement !== undefined, repair === '')}${advisor}${scopeReminder}${submitCheck}`
}

export function renderSameSessionOutputCorrection(
  definition: ExperimentDefinition, diagnostics: readonly string[], nativeSearchTool: string,
  promptKind?: TaskDefinition['promptKind'],
): string {
  if (diagnostics.length === 0) throw new Error('output correction requires exact validator diagnostics')
  const text = definition.prompts
  // Recon searches for background, not for how a mechanism fails.
  const question = promptKind === 'recon' ? fill(RECON_SEARCH_QUESTION, { TOOL: nativeSearchTool })
    : nativeSearchInstruction(definition, nativeSearchTool)
  const searchRepair = diagnostics.some(value => value.includes('no successful native search queries recorded in this session'))
    ? fill(text.correctionSearchMissing, { SEARCH_QUESTION: question })
    : fill(text.correctionCitations, { SEARCH_QUESTION: question })
  const instruction = needsSearchInvestigation(diagnostics)
    ? `${searchRepair} ${text.correctionSearchUpdate}`
    : text.correctionFormat
  return `${instruction} ${text.correctionDiagnostics}\n${diagnostics.map(value => `- ${value}`).join('\n')}`
}

export async function composePrompt(input: {
  definition: ExperimentDefinition
  runId: string
  stage: StageDefinition
  wave: WaveDefinition
  task: TaskDefinition
  visibleArtifacts: readonly ArtifactRecord[]
  releaseDigest: string
  deadline?: string
  diagnostics?: readonly string[]
  formatRepairOnly?: boolean
}): Promise<Pick<AgentRequest, 'prompt' | 'promptDigest'>> {
  const prompt = renderTaskPrompt({
    definition: input.definition,
    task: input.task,
    stageKind: input.stage.kind,
    visibleArtifacts: input.visibleArtifacts,
    deadline: input.deadline ?? new Date(Date.now() + input.definition.limits.maxWallTimeMs).toISOString(),
    ...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
    ...(input.formatRepairOnly === undefined ? {} : { formatRepairOnly: input.formatRepairOnly }),
  })
  return { prompt, promptDigest: await sha256(prompt) }
}

export function selectSealedArtifacts(
  artifacts: readonly ArtifactRecord[],
  waveReceipts: readonly WaveReceipt[],
): readonly ArtifactRecord[] {
  const exactIds = new Set(waveReceipts.flatMap(receipt => (
    receipt.artifactRefs?.map(reference => reference.id) ?? []
  )))
  const legacyKeys = new Set(waveReceipts.filter(receipt => receipt.artifactRefs === undefined).flatMap(receipt => (
    receipt.artifactDigests.map(digest => JSON.stringify([receipt.stageId, receipt.waveId, digest]))
  )))
  return artifacts.filter(artifact => exactIds.has(artifact.id) || legacyKeys.has(JSON.stringify([
    artifact.stageId, artifact.waveId, artifact.contentDigest,
  ])))
}

export function selectVisibleArtifacts(
  task: TaskDefinition,
  artifacts: readonly ArtifactRecord[],
  waveReceipts: readonly WaveReceipt[],
  stageIndex: number,
  waveIndex: number,
  definition: ExperimentDefinition,
): readonly ArtifactRecord[] {
  const sealedArtifacts = selectSealedArtifacts(artifacts, waveReceipts)
  // The release describes the review union as a previous-wave operation because
  // its model-produced inputs are the two reviews. The deterministic union also
  // needs the frozen upstream dispositions to publish the complete verifier
  // eligibility manifest; exposing them here adds no model-visible context.
  if (task.providerClass === 'deterministic' && task.promptKind === 'review-union') return sealedArtifacts
  if (task.visibility === 'none') return []
  if (task.visibility === 'all-accepted') return sealedArtifacts
  const stage = definition.stages[stageIndex]
  if (stage === undefined) return []
  if (task.visibility === 'previous-wave') {
    const previous = stage.waves[waveIndex - 1]
    return previous === undefined ? [] : sealedArtifacts.filter((artifact) => (
      artifact.stageId === stage.id && artifact.waveId === previous.id && artifact.status === 'accepted'
    ))
  }
  const acceptedFrontier = sealedArtifacts.filter((artifact) => artifact.status === 'accepted' && (
    definition.stages.findIndex((entry) => entry.id === artifact.stageId) < stageIndex
    || (artifact.stageId === stage.id && artifact.waveId !== stage.waves[waveIndex]?.id)
  ))
  return task.promptKind === 'research'
    ? acceptedFrontier.filter(isDiscoveryFrontierArtifact)
    : acceptedFrontier
}
