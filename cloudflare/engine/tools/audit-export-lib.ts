import MarkdownIt from 'markdown-it'
import type { ArtifactRecord, ProtocolMetadata, ProviderUsage } from '../src/contracts.js'
import { needsSearchInvestigation } from '../src/prompts.js'
import { sumRecordedUsage } from '../src/recorded-usage.js'
import { subscriptionSwitches, validSubscriptionLimits } from '../container/subscription-limits.mjs'
// @ts-ignore The container module has no declaration file; the release build (allowJs) reads it directly.
import * as nativeSearch from '../container/native-search-evidence.mjs'

interface SearchEvidence { completed: readonly unknown[], failed: number, incomplete: number }
const { claudeNativeSearchEvidence, codexExaSearchEvidence, dshNativeSearchEvidence, exaSearchTools } = nativeSearch as unknown as {
  claudeNativeSearchEvidence(stdout: string): SearchEvidence
  codexExaSearchEvidence(stdout: string): SearchEvidence
  dshNativeSearchEvidence(stdout: string): SearchEvidence
  exaSearchTools: readonly string[]
}

// Read-only exports of one audit (findings:export and benchmark:export). Everything here is a pure function of what
// the operator can already read through the control API (`/v1/runs/:id` and `/v1/monitor/runs/...`),
// except collectAuditInput, which only sends GET requests.

const auditIdPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export interface AuditArtifact {
  stageId: string
  waveId: string
  taskId: string
  status: ArtifactRecord['status']
  model: string
  protocol: ProtocolMetadata
  usage: ProviderUsage
  unavailableReason?: ArtifactRecord['unavailableReason']
  execution?: { runId: string }
  contentDigest?: string
  files?: readonly string[]
}

export interface AuditRejection {
  stageId: string
  waveId: string
  taskId: string
  attempt: number
  outputDigest: string | null
  diagnostics: readonly string[]
  usage: ProviderUsage
  providerBackoff?: { signature: string }
  nativeTransport?: { code: string }
  nativeTerminalCustody?: { code: string }
  execution?: { runId: string }
}

/** The fields of `GET /v1/runs/:id` → `state` this export reads. */
export interface AuditState {
  runId: string
  experimentId: string
  status: string
  terminalReason: string | null
  releaseDigest: string
  artifacts: readonly AuditArtifact[]
  rejectedAttempts: readonly AuditRejection[]
  journal: readonly { type: string, payload: unknown }[]
}

export interface AuditTiming { startedAt: string | null, finishedAt: string | null, elapsedMs: number | null }

export interface AuditTaskView {
  taskId: string
  agentId: string
  modelPool?: string
  role: string
  /** The lens dealt to a research task, in audits with lenses. */
  lens?: string
  promptKind?: string
  model: string
  provider: string
}

export interface AuditPoolConfig {
  id: string
  backend: string
  model: string
  agents: number
  provider?: string
  /** API-key pools (DSH) price their own calls from these rates (container/dsh-cost.mjs). */
  connection?: { costRates?: unknown }
}

/** The fields of the dashboard snapshot (`GET /v1/monitor/runs/:id`) this export reads. */
export interface AuditSnapshot {
  timing?: AuditTiming
  stages: readonly { id: string, kind: string, timing?: AuditTiming }[]
  waves: readonly { id: string, stageId: string, sourceWaveId?: string, status: string, tasks: readonly AuditTaskView[] }[]
  control?: { blockedTasks: readonly { taskId: string, category: string, message: string }[] }
  configuration?: {
    promptDigest?: string
    poolPrompts?: readonly { pool: string, digest: string }[]
    pools?: readonly AuditPoolConfig[]
    /** Lens IDs in priority order, in audits with lenses. */
    lenses?: readonly string[]
  }
}

/** One attempt's agent log as the dashboard agent route returns it; stdout only. */
export interface AuditAttemptLog {
  stageId: string
  waveId: string
  taskId: string
  attemptId: string | null
  attempt: number | null
  mode: 'captured' | 'stderr-tail-only' | 'not-recorded' | 'unreadable'
  complete: boolean
  truncated: boolean
  stdout: string
  error?: string
}

/** The final report Markdown (the reporter's finding-draft.md) and the accepted artifact it came from. */
export interface AuditReport { markdown: string, artifactDigest: string }

export interface AuditExportInput {
  auditId: string
  report: AuditReport | null
  state: AuditState
  snapshot: AuditSnapshot
  logs: readonly AuditAttemptLog[]
  flagDomains: readonly string[] | null
  generatedAt: string
}

/** A mistake in how a command was called: the commands print its message without a stack trace and exit 1. */
export class ExportUsageError extends Error {}

export function parseFlagDomains(text: string): string[] {
  const domains = text.split(',').map(value => value.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, ''))
    .filter(value => value !== '')
  if (domains.length === 0) throw new ExportUsageError('--flag-domains needs at least one domain')
  for (const domain of domains) {
    if (!domainPattern.test(domain)) throw new ExportUsageError(`invalid domain in --flag-domains: ${domain}`)
  }
  return [...new Set(domains)]
}

export interface ExportArgs { auditId: string, out: string, flagDomains?: string[] }

/** `findings:export AUDIT_ID --out DIR`; `benchmark:export` also takes `--flag-domains`. */
export function parseExportArgs(argv: readonly string[], command: 'findings' | 'benchmark'): ExportArgs {
  const usage = command === 'findings' ? 'usage: findings:export AUDIT_ID --out DIR'
    : 'usage: benchmark:export AUDIT_ID --out DIR [--flag-domains a.com,b.org]'
  const options = command === 'findings' ? ['--out'] : ['--out', '--flag-domains']
  const args = argv[0] === '--' ? argv.slice(1) : argv
  const fail = (problem?: string): never => { throw new ExportUsageError(problem === undefined ? usage : `${problem}\n${usage}`) }
  let auditId: string | undefined, out: string | undefined, flagDomains: string[] | undefined
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (options.includes(arg)) {
      const value = args[index + 1]
      index += 1
      if (value === undefined) fail(`${arg} needs a value`)
      if (arg === '--out') out = value
      else flagDomains = parseFlagDomains(value!)
    } else if (arg.startsWith('-')) fail(`unknown option ${arg}`)
    else if (auditId !== undefined) fail(`unexpected argument ${arg}`)
    else auditId = arg
  }
  if (auditId === undefined || out === undefined || out === '') fail()
  if (!auditIdPattern.test(auditId!)) throw new ExportUsageError('audit ID must be a valid run ID')
  return { auditId: auditId!, out: out!, ...(flagDomains === undefined ? {} : { flagDomains }) }
}

// ---------------------------------------------------------------------------------------------
// Task, pool and log helpers

const key = (...parts: readonly string[]) => parts.join('\0')

function taskIndex(snapshot: AuditSnapshot) {
  const exact = new Map<string, { stageId: string, waveId: string, view: AuditTaskView }>()
  const byId = new Map<string, { stageId: string, waveId: string, view: AuditTaskView }>()
  for (const wave of snapshot.waves) {
    const waveId = wave.sourceWaveId ?? wave.id
    for (const view of wave.tasks) {
      const entry = { stageId: wave.stageId, waveId, view }
      exact.set(key(wave.stageId, waveId, view.taskId), entry)
      if (!byId.has(view.taskId)) byId.set(view.taskId, entry)
    }
  }
  const find = (stageId: string, waveId: string, taskId: string) => exact.get(key(stageId, waveId, taskId)) ?? byId.get(taskId)
  return { find, byId: (taskId: string) => byId.get(taskId), poolOf: (stageId: string, waveId: string, taskId: string) =>
    find(stageId, waveId, taskId)?.view.modelPool ?? null, poolOfTask: (taskId: string) => byId.get(taskId)?.view.modelPool ?? null }
}

function* jsonLines(text: string): Generator<Record<string, unknown>> {
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let value: unknown
    try { value = JSON.parse(line) } catch { continue }
    if (record(value)) yield value
  }
}

interface AttemptAdmission { stageId: string, waveId: string, taskId: string, attempt: number,
  formatRepairOrdinal?: number, formatRepairSourceDigest?: string }

function admissions(state: AuditState): AttemptAdmission[] {
  return state.journal.filter(event => event.type === 'agent.attempt-admitted' && record(event.payload)
    && ['stageId', 'waveId', 'taskId'].every(name => typeof (event.payload as Record<string, unknown>)[name] === 'string'))
    .map(event => event.payload as AttemptAdmission)
}

/** Codex built-in web search, from the CLI's own events. The receipt also checks the session
 * journal, which the log does not hold, so a failed search the CLI reports as completed counts here. */
function codexCliSearches(stdout: string) {
  const started = new Set<string>()
  let succeeded = 0, failed = 0
  for (const event of jsonLines(stdout)) {
    const item = event.item
    if (!record(item) || item.type !== 'web_search' || typeof item.id !== 'string') continue
    if (event.type === 'item.started') started.add(item.id)
    if (event.type !== 'item.completed') continue
    started.delete(item.id)
    const action = item.action
    if (!record(action) || action.type !== 'search') continue
    const queries = typeof action.query === 'string' ? [action.query] : Array.isArray(action.queries) ? action.queries : []
    if (queries.length > 0 && queries.every(query => typeof query === 'string' && query.trim() !== '')) succeeded += 1
    else failed += 1
  }
  return { succeeded, failed, unfinished: started.size }
}

/** The runner's own parsers (container/native-search-evidence.mjs). Their event shapes do not overlap. */
function searchCounts(stdout: string) {
  const parsed = [dshNativeSearchEvidence(stdout), claudeNativeSearchEvidence(stdout), codexExaSearchEvidence(stdout)]
  const cli = codexCliSearches(stdout)
  return {
    succeeded: cli.succeeded + parsed.reduce((total, item) => total + item.completed.length, 0),
    failed: cli.failed + parsed.reduce((total, item) => total + item.failed, 0),
    unfinished: cli.unfinished + parsed.reduce((total, item) => total + item.incomplete, 0),
  }
}

// ---------------------------------------------------------------------------------------------
// Report items: the final report Markdown (finding-draft.md)

const markdown = new MarkdownIt({ html: false, linkify: false })

export interface ReportItemText {
  /** The heading line as written, which the reporter's reportSections entries name. */
  heading: string
  /** The whole Markdown section, from its heading to the next heading of the same or a higher level. */
  section: string
  /** The text after the first "Severity:" line of the section, trimmed; `missing` without one. */
  severity: string
}

/** Every "## Report item ..." section of a report. Reports written before the severity line still parse. */
export function parseReportItems(text: string): ReportItemText[] {
  const lines = text.split('\n')
  const tokens = markdown.parse(text, {})
  const headings = tokens.flatMap((token, index) => token.type === 'heading_open' && token.map !== null
    ? [{ line: token.map[0], level: Number(token.tag.slice(1)), title: tokens[index + 1]?.content.trim() ?? '' }] : [])
  return headings.filter(heading => heading.level === 2 && /^Report item\b/i.test(heading.title)).map(heading => {
    const end = headings.find(next => next.line > heading.line && next.level <= 2)?.line ?? lines.length
    const body = lines.slice(heading.line, end)
    const severityLine = body.slice(1).map(line => line.trim()).find(line => line.startsWith('Severity:'))
    const severity = severityLine?.slice('Severity:'.length).trim() ?? ''
    return { heading: lines[heading.line]!.trim(), section: body.join('\n').trimEnd(), severity: severity === '' ? 'missing' : severity }
  })
}

// ---------------------------------------------------------------------------------------------
// Lineage: every observation and every report item, from the structured records only

interface FirstTask { taskId: string, stageId: string, waveId: string, pool: string | null, family: string | null,
  lane: string | null, role: string | null, model: string, lens: string | null }
interface Outcome { reference: string, behavior: string, exploitability: string, evidenceMethod?: string }

interface Observation {
  id: string
  title: string
  kind: 'research' | 'challenge' | null
  firstTask: FirstTask | null
  disposition: string | null
  reference: string | null
  decisions: { reviewer: string, action: string, finalDisposition: string, finalReference: string }[]
  keptByReview: boolean
  verification: Outcome[]
  inReport: boolean
  reportSections: string[]
}

const kept = (disposition: string, reference: string) => disposition !== 'refuted' && reference.trim() !== ''
  && reference.trim().toLowerCase() !== 'none'
const keptPrimary = (observation: Observation) => observation.disposition !== null && observation.reference !== null
  && kept(observation.disposition, observation.reference)
/** A refutation that a reviewer overturned, as the dashboard reads it: the reviewers' final decision wins. */
const restoredByReview = (observation: Observation) => observation.disposition === 'refuted' && observation.keptByReview
/** Refuted at synthesis (or by the coverage task that raised it), and no reviewer restored it. */
const refutedAtSynthesis = (observation: Observation) => observation.disposition === 'refuted' && !observation.keptByReview
/** The references an observation was merged into: by synthesis or coverage, or by negative review when it restored a refutation. */
const foundReferences = (observation: Observation): string[] => keptPrimary(observation) ? [observation.reference!.trim()]
  : restoredByReview(observation) ? [...new Set(observation.decisions.filter(item => kept(item.finalDisposition, item.finalReference))
    .map(item => item.finalReference.trim()))] : []
/** The observation's standing after negative review, as the dashboard reads it: the reviewers' final decision wins.
 * The synthesis fields stay as the record of what synthesis decided. */
const finalStanding = (observation: Observation): { finalDisposition: string | null, finalReferences: string[] } => {
  if (restoredByReview(observation)) {
    const decision = observation.decisions.find(item => kept(item.finalDisposition, item.finalReference))!
    return { finalDisposition: decision.finalDisposition, finalReferences: foundReferences(observation) }
  }
  if (keptPrimary(observation) && observation.decisions.length > 0 && !observation.keptByReview) {
    return { finalDisposition: 'refuted', finalReferences: [] }
  }
  return { finalDisposition: observation.disposition, finalReferences: foundReferences(observation) }
}
const familyOf = (pool: AuditPoolConfig) => `${pool.backend}:${pool.model}`
/** Per-lens counts put tasks without a lens (builders, pools with lenses: false, later stages) under "none". */
const NO_LENS = 'none'
const lensOf = (task: FirstTask) => task.lens ?? NO_LENS

function lineage(input: AuditExportInput) {
  const { state, snapshot } = input
  const tasks = taskIndex(snapshot)
  const pools = new Map((snapshot.configuration?.pools ?? []).map(pool => [pool.id, pool]))
  const observations = new Map<string, Observation>()
  const observation = (id: string): Observation => {
    let found = observations.get(id)
    if (found === undefined) {
      found = { id, title: '', kind: null, firstTask: null, disposition: null, reference: null, decisions: [], keptByReview: false,
        verification: [], inReport: false, reportSections: [] }
      observations.set(id, found)
    }
    return found
  }
  const raise = (id: string, title: string, kind: 'research' | 'challenge', source: { stageId: string, waveId: string | null, taskId: string, model: string }) => {
    const found = observation(id)
    if (found.kind !== null) return
    const located = source.waveId === null ? tasks.byId(source.taskId) : tasks.find(source.stageId, source.waveId, source.taskId)
    const pool = located?.view.modelPool ?? null
    const config = pool === null ? undefined : pools.get(pool)
    found.kind = kind
    found.title = title
    found.firstTask = { taskId: source.taskId, stageId: source.stageId, waveId: source.waveId ?? located?.waveId ?? '', pool,
      family: config === undefined ? null : familyOf(config), lane: located?.view.agentId ?? null,
      role: located?.view.promptKind === 'research' ? located.view.role : null, model: source.model, lens: located?.view.lens ?? null }
  }
  const primary = (id: string, disposition: string, reference: string) => {
    const found = observation(id)
    if (found.disposition !== null) return
    found.disposition = disposition
    found.reference = reference
  }
  const accepted = state.artifacts.filter(artifact => artifact.status === 'accepted')
  for (const artifact of accepted) {
    const source = { stageId: artifact.stageId, waveId: artifact.waveId, taskId: artifact.taskId, model: artifact.model }
    for (const item of artifact.protocol.research?.observations ?? []) raise(item.id, item.statement, 'research', source)
    for (const item of artifact.protocol.challengeObservations ?? []) {
      raise(item.id, item.rationale, 'challenge', source)
      primary(item.id, item.disposition, item.reference)
    }
  }
  for (const artifact of accepted) for (const entry of artifact.protocol.coverageUnion ?? []) {
    // The union keeps the source task and model even when the source artifact is not in this record.
    raise(entry.observation.id, entry.observation.rationale, 'challenge',
      { stageId: artifact.stageId, waveId: null, taskId: entry.sourceTaskId, model: entry.model })
    primary(entry.observation.id, entry.observation.disposition, entry.observation.reference)
  }
  for (const artifact of accepted) for (const item of artifact.protocol.synthesisDispositions ?? []) primary(item.id, item.disposition, item.reference)
  const review = (reviewer: string, decision: { observationId: string, action: string, finalDisposition: string, finalReference: string }) => {
    const found = observation(decision.observationId)
    if (found.decisions.some(item => item.reviewer === reviewer)) return
    found.decisions.push({ reviewer, action: decision.action, finalDisposition: decision.finalDisposition, finalReference: decision.finalReference })
    found.keptByReview ||= kept(decision.finalDisposition, decision.finalReference)
  }
  for (const artifact of accepted) {
    for (const decision of artifact.protocol.reviewDecisions ?? []) review(artifact.taskId, decision)
    for (const entry of artifact.protocol.reviewUnion ?? []) for (const decision of entry.decisions) review(decision.reviewerTaskId, decision)
  }
  const outcomes = accepted.flatMap(artifact => artifact.protocol.verificationOutcomes ?? [])
  const outcome = (item: (typeof outcomes)[number]): Outcome => ({ reference: item.reference, behavior: item.behavior,
    exploitability: item.exploitability, ...(item.evidenceMethod === undefined ? {} : { evidenceMethod: item.evidenceMethod }) })
  // Outcomes without observation IDs are archived group assessments; they are not credited to any observation.
  for (const item of outcomes) for (const id of item.observationIds ?? []) observation(id).verification.push(outcome(item))
  for (const artifact of accepted) for (const custody of artifact.protocol.finalCustody?.observations ?? []) {
    const found = observation(custody.observationId)
    found.inReport ||= custody.retainedReferences.length > 0
    for (const link of custody.reportSections ?? []) if (!found.reportSections.includes(link.section)) found.reportSections.push(link.section)
  }
  const all = [...observations.values()]

  // Report items: sections of the final report, linked to references and observations by the reporter's reportSections.
  const reporter = input.report === null ? undefined
    : accepted.find(artifact => artifact.contentDigest === input.report!.artifactDigest)
  const links = reporter?.protocol.reportSections
    ?? accepted.flatMap(artifact => artifact.protocol.finalCustody?.observations.flatMap(item => item.reportSections ?? []) ?? [])
  const reportItems = (input.report === null ? [] : parseReportItems(input.report.markdown)).map(text => {
    const pairs: { reference: string, observationId: string }[] = []
    for (const item of links) {
      if (item.section.trim() !== text.heading || pairs.some(pair => pair.reference === item.reference && pair.observationId === item.observationId)) continue
      pairs.push({ reference: item.reference, observationId: item.observationId })
    }
    const references = [...new Set(pairs.map(pair => pair.reference))]
    const upper = new Set(references.map(reference => reference.toUpperCase()))
    // Found by: every observation merged into one of its references by synthesis or coverage, or restored there by review.
    const finders = all.filter(item => foundReferences(item).some(reference => upper.has(reference.toUpperCase())))
    const known = finders.filter(item => item.firstTask !== null)
    const distinct = (values: (string | null)[]) => [...new Set(values.filter((value): value is string => value !== null))]
    const itemOutcomes = outcomes.flatMap(item => !upper.has(item.reference.trim().toUpperCase()) ? []
      : item.observationIds === undefined ? [{ ...outcome(item), observationId: null as string | null }]
        : item.observationIds.filter(id => pairs.some(pair => pair.observationId === id && pair.reference.toUpperCase() === item.reference.toUpperCase()))
          .map(id => ({ ...outcome(item), observationId: id as string | null })))
    const verified = itemOutcomes.some(item => item.behavior === 'reproduced' && item.exploitability === 'supported')
    const firstFinder = known[0] ?? null
    return { ...text, references, pairs, title: firstFinder?.title || text.heading.replace(/^#+\s*/, ''),
      finders, firstFinder: firstFinder?.firstTask ?? null,
      foundBy: { families: distinct(known.map(item => item.firstTask!.family)), pools: distinct(known.map(item => item.firstTask!.pool)),
        lanes: distinct(known.map(item => item.firstTask!.lane)), lenses: distinct(known.map(item => lensOf(item.firstTask!))) },
      outcomes: itemOutcomes, verified, unverifiedReason: verified ? null : unverifiedReason(itemOutcomes) }
  })
  return { tasks, pools, observations: all, reportItems, outcomes, links, partial: partialAudit(state) }
}

/** Every verified reference, outcomes grouped once per reference whatever heading discusses it. */
function verifiedReferences(model: Pick<ReturnType<typeof lineage>, 'outcomes' | 'links' | 'reportItems'>) {
  const byReference = new Map<string, { reference: string, headings: string[], outcomes: (Outcome & { observationId: string | null })[] }>()
  const entry = (reference: string) => {
    const name = reference.trim().toUpperCase()
    let found = byReference.get(name)
    if (found === undefined) { found = { reference: reference.trim(), headings: [], outcomes: [] }; byReference.set(name, found) }
    return found
  }
  for (const item of model.outcomes) {
    const base: Outcome = { reference: item.reference, behavior: item.behavior, exploitability: item.exploitability,
      ...(item.evidenceMethod === undefined ? {} : { evidenceMethod: item.evidenceMethod }) }
    for (const observationId of item.observationIds ?? [null]) entry(item.reference).outcomes.push({ ...base, observationId })
  }
  for (const link of model.links) {
    const found = entry(link.reference)
    if (!found.headings.includes(link.section.trim())) found.headings.push(link.section.trim())
  }
  const reported = new Set(model.reportItems.flatMap(item => item.references.map(reference => reference.trim().toUpperCase())))
  return [...byReference.entries()].map(([name, value]) => ({ ...value, reported: reported.has(name) }))
}

/** A reference whose exploit verification refuted, with no outcome that supports it. */
const refutedOutcomes = (outcomes: readonly Outcome[]) => outcomes.some(item => item.exploitability === 'refuted')
  && !outcomes.some(item => item.exploitability === 'supported')

/** A run that has not reached a terminal status is a partial snapshot: severities and verification may still change. */
export const partialAudit = (state: Pick<AuditState, 'status'>) => !['completed', 'failed', 'stopped'].includes(state.status)
export const NOT_YET_AVAILABLE = 'not-yet-available'

/** The one stderr line both commands print for a partial snapshot, or null for a finished audit. */
export function partialWarning(auditId: string, state: Pick<AuditState, 'status'>): string | null {
  return partialAudit(state) ? `warning: audit ${auditId} is ${state.status}; this export is a partial snapshot (run it after the audit finishes)` : null
}

/** Why no outcome of a report item is both reproduced and supported; the strongest reason wins. */
function unverifiedReason(outcomes: readonly Outcome[]): string {
  if (outcomes.length === 0) return 'no-outcome'
  if (outcomes.some(item => item.exploitability === 'refuted')) return 'refuted'
  if (outcomes.some(item => item.behavior === 'not-reproduced')) return 'not-reproduced'
  if (outcomes.every(item => item.evidenceMethod === 'not-attempted')) return 'not-attempted'
  return 'unresolved'
}

function furthestStage(observation: Observation): string {
  if (observation.inReport) return 'report'
  if (observation.verification.length > 0) return 'verification'
  if (observation.keptByReview) return 'negative-review'
  if (observation.kind === 'research' && keptPrimary(observation)) return 'synthesis'
  return observation.firstTask?.stageId ?? 'unknown'
}

// A cell that starts like a formula is read as text by spreadsheets (agent text is untrusted).
const csvCell = (value: string) => {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}
const csv = (columns: readonly string[], rows: readonly Record<string, string>[]) =>
  `${[columns.join(','), ...rows.map(row => columns.map(column => csvCell(row[column] ?? '')).join(','))].join('\r\n')}\r\n`

// ---------------------------------------------------------------------------------------------
// findings:export: every report item and every observation, for any audit

export const FINDINGS_CSV_COLUMNS = ['heading', 'references', 'title', 'severity', 'verification', 'foundByFamilies',
  'foundByPools', 'uniqueFamily', 'uniquePool', 'firstTask', 'firstPool', 'firstLane', 'firstWave', 'firstLens', 'answerKeyId', 'scorerNote'] as const

/** Unique: found by exactly one family, or by exactly one pool. */
const uniqueToFamily = (item: { foundBy: { families: readonly string[] } }) => item.foundBy.families.length === 1
const uniqueToPool = (item: { foundBy: { pools: readonly string[] } }) => item.foundBy.pools.length === 1

const pairOutcomes = (outcomes: readonly (Outcome & { observationId: string | null })[]) =>
  outcomes.map(item => `${item.reference}${item.observationId === null ? '' : `/${item.observationId}`}: ${item.behavior}/${item.exploitability}`).join('; ')

export function findingsCsv(input: AuditExportInput): string {
  const { reportItems, partial } = lineage(input)
  return csv(FINDINGS_CSV_COLUMNS, reportItems.map(item => ({
    heading: item.heading, references: item.references.join('; '), title: item.title, severity: partial ? 'missing' : item.severity,
    verification: pairOutcomes(item.outcomes), foundByFamilies: item.foundBy.families.join('; '), foundByPools: item.foundBy.pools.join('; '),
    uniqueFamily: uniqueToFamily(item) ? 'yes' : 'no', uniquePool: uniqueToPool(item) ? 'yes' : 'no',
    firstTask: item.firstFinder?.taskId ?? '', firstPool: item.firstFinder?.pool ?? '', firstLane: item.firstFinder?.lane ?? '',
    firstWave: item.firstFinder?.waveId ?? '', firstLens: item.firstFinder?.lens ?? '', answerKeyId: '', scorerNote: '',
  })))
}

export function findingsJson(input: AuditExportInput) {
  const model = lineage(input)
  const { observations, reportItems, partial } = model
  const referenceCounts = new Map<string, number>()
  for (const item of observations) {
    if (!keptPrimary(item)) continue
    const reference = item.reference!.trim().toUpperCase()
    referenceCounts.set(reference, (referenceCounts.get(reference) ?? 0) + 1)
  }
  return {
    schemaVersion: 1 as const,
    generatedAt: input.generatedAt,
    header: { auditId: input.auditId, experimentId: input.state.experimentId, status: input.state.status, partial,
      releaseDigest: input.state.releaseDigest, reportArtifactDigest: input.report?.artifactDigest ?? null },
    reportItems: reportItems.map(item => ({ heading: item.heading, references: item.references, pairs: item.pairs, title: item.title,
      // Until the audit finishes, severity and verification may still change: shown as not yet available.
      severity: partial ? 'missing' : item.severity, verification: item.outcomes, verified: partial ? null : item.verified,
      unverifiedReason: partial ? NOT_YET_AVAILABLE : item.unverifiedReason,
      foundBy: item.foundBy, uniqueFamily: uniqueToFamily(item), uniquePool: uniqueToPool(item), firstFinder: item.firstFinder,
      section: item.section })),
    // References that were verified or discussed but have no "## Report item", with the heading that discusses them.
    discussedNotReported: verifiedReferences(model).filter(item => !item.reported)
      .map(item => ({ reference: item.reference, headings: item.headings, outcomes: item.outcomes })),
    observations: observations.map(item => ({ id: item.id, title: item.title, firstTask: item.firstTask,
      furthestStage: furthestStage(item), disposition: item.disposition, synthesisReference: item.reference, ...finalStanding(item),
      itemsInReference: keptPrimary(item) ? referenceCounts.get(item.reference!.trim().toUpperCase()) ?? 0 : null,
      reviewDecisions: item.decisions, verificationOutcomes: item.verification, reportSections: item.reportSections })),
    limitations: [
      'Lineage follows only structured records: observation IDs, dispositions, review decisions, outcome observationIds and final custody.',
      'A report item is linked to references and observations only through the reporter\'s reportSections; a report written before them has none.',
      'severity is the text after the first "Severity:" line of a report item, as written; "missing" when there is none.',
      ...(partial ? ['The audit has not finished: this is a partial snapshot; severity and verification are not yet available.'] : []),
    ],
  }
}

/** A report item verification refuted: every outcome refutes exploitability or did not reproduce the behavior. */
function refutedItem(item: { outcomes: readonly Outcome[] }): boolean {
  return item.outcomes.length > 0 && item.outcomes.every(outcome => outcome.exploitability === 'refuted' || outcome.behavior === 'not-reproduced')
}

/** The client-facing draft: the reporter's items most severe first, without the ones verification refuted,
 * and one item per reference (a later item that only repeats an earlier item's references is merged into it). */
export function finalReportMarkdown(input: AuditExportInput): string {
  const { reportItems, partial } = lineage(input)
  const order: readonly string[] = [...SEVERITY_BUCKETS, 'missing']
  const rank = (severity: string) => order.indexOf(severityBucket(severity))
  const ordered = reportItems.map((item, index) => ({ item, index }))
    .toSorted((left, right) => rank(left.item.severity) - rank(right.item.severity) || left.index - right.index).map(value => value.item)
  const kept: typeof ordered = [], left: string[] = [], seen = new Set<string>()
  for (const item of ordered) {
    if (refutedItem(item)) { left.push(`- ${item.title}: refuted by verification`); continue }
    const references = item.references.map(reference => reference.toUpperCase())
    if (references.length > 0 && references.every(reference => seen.has(reference))) {
      left.push(`- ${item.title}: same references as an item above (${item.references.join(', ')})`)
      continue
    }
    references.forEach(reference => seen.add(reference))
    kept.push(item)
  }
  const rows = kept.map((item, index) => `| ${index + 1} | ${item.title.replace(/\|/g, '\\|')} | ${partial ? 'missing' : severityBucket(item.severity)} | ${item.verified ? 'yes' : (item.unverifiedReason ?? 'no')} |`)
  return [
    `# Final report draft: ${input.auditId}`, '',
    ...(partial ? ['> The audit has not finished: severities and verification may still change.', ''] : []),
    `Generated ${input.generatedAt} from the reporter's draft. Items that verification refuted are left out; review every item before sending.`, '',
    '| # | Item | Severity | Verified |', '|---|---|---|---|', ...rows, '',
    ...kept.map(item => item.section), '',
    ...(left.length === 0 ? [] : ['## Left out', '', ...left, '']),
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------
// Shared log and reliability helpers

const searchMissing = 'no successful native search queries recorded in this session' // as in src/prompts.ts

/** The correction prompt the engine chose for this rejected output (src/prompts.ts). */
function correctionReason(diagnostics: readonly string[]): string {
  if (!needsSearchInvestigation(diagnostics)) return 'output-validation'
  return diagnostics.some(value => value.includes(searchMissing)) ? 'search-missing' : 'search-citations'
}

function retryReason(rejection: AuditRejection): string {
  if (rejection.providerBackoff !== undefined) return `provider-backoff:${rejection.providerBackoff.signature}`
  if (rejection.nativeTransport !== undefined) return `transport:${rejection.nativeTransport.code}`
  if (rejection.nativeTerminalCustody !== undefined) return `credential-rejected:${rejection.nativeTerminalCustody.code}`
  return 'no-output'
}

const increment = (counts: Record<string, number>, name: string) => { counts[name] = (counts[name] ?? 0) + 1 }

function subscriptionUsage(logs: readonly AuditAttemptLog[]) {
  const windows = new Map<string, { provider: string, window: string,
    points: { observedAt: string, usedPercent: number, resetsAt: string | null }[] }>()
  let switched = false
  for (const log of logs) {
    switched ||= subscriptionSwitches(log.stdout).length > 0
    for (const event of jsonLines(log.stdout)) {
      if (event.type !== 'subscription_limits' || event.limits === undefined || !validSubscriptionLimits(event.limits)) continue
      const limits = event.limits!
      for (const window of limits.windows) {
        if (window.usedPercent === null) continue
        const name = key(limits.provider, window.name)
        const entry = windows.get(name) ?? { provider: limits.provider, window: window.name, points: [] }
        entry.points.push({ observedAt: limits.observedAt, usedPercent: window.usedPercent, resetsAt: window.resetsAt })
        windows.set(name, entry)
      }
    }
  }
  return [...windows.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, entry]) => {
    const points = entry.points.toSorted((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt))
    const first = points[0]!, last = points.at(-1)!
    // Usage across a reset or across accounts is not one quantity; never subtract it.
    const reason = switched ? 'Claude account switched during the run'
      : first.resetsAt === null || last.resetsAt === null ? 'reset time not reported'
        : first.resetsAt !== last.resetsAt || last.usedPercent < first.usedPercent ? 'window reset between the observations'
          : null
    return { provider: entry.provider, window: entry.window, first, last,
      usedPercentDifference: reason === null ? Number((last.usedPercent - first.usedPercent).toFixed(6)) : null,
      comparable: reason === null, ...(reason === null ? {} : { reason }) }
  })
}

/** Where a flagged domain can appear in an attempt log: tool inputs and search results, by event shape. */
function logReferences(stdout: string): { kind: 'search-result' | 'fetch' | 'command', text: string }[] {
  const found: { kind: 'search-result' | 'fetch' | 'command', text: string }[] = []
  const searchTools = new Set([...exaSearchTools, ...exaSearchTools.map(tool => `mcp__exa__${tool}`), 'web_search'])
  const pendingSearches = new Set<string>()
  const input = (value: unknown) => {
    if (!record(value)) return
    for (const name of ['command', 'cmd']) if (typeof value[name] === 'string') found.push({ kind: 'command', text: value[name] })
    if (typeof value.url === 'string') found.push({ kind: 'fetch', text: value.url })
    if (Array.isArray(value.urls)) for (const url of value.urls) if (typeof url === 'string') found.push({ kind: 'fetch', text: url })
  }
  const toolCall = (tool: unknown, callId: unknown, value: unknown) => {
    if (typeof tool === 'string' && searchTools.has(tool) && typeof callId === 'string') pendingSearches.add(callId)
    else input(value)
  }
  const toolResult = (callId: unknown, text: string) => {
    if (typeof callId === 'string' && pendingSearches.delete(callId)) found.push({ kind: 'search-result', text })
  }
  const text = (value: unknown): string => typeof value === 'string' ? value : Array.isArray(value)
    ? value.filter(part => record(part) && part.type === 'text' && typeof part.text === 'string').map(part => (part as { text: string }).text).join('\n')
    : ''
  for (const event of jsonLines(stdout)) {
    const item = event.item
    if (record(item) && (event.type === 'item.started' || event.type === 'item.completed')) {
      // Codex CLI items.
      if (item.type === 'command_execution' && typeof item.command === 'string') found.push({ kind: 'command', text: item.command })
      if (item.type === 'web_search' && record(item.action) && typeof item.action.url === 'string') found.push({ kind: 'fetch', text: item.action.url })
      if (item.type === 'mcp_tool_call') {
        if (item.server === 'exa' && typeof item.tool === 'string' && exaSearchTools.includes(item.tool)) {
          if (event.type === 'item.completed' && record(item.result)) found.push({ kind: 'search-result', text: text(item.result.content) })
        } else input(item.arguments)
      }
      continue
    }
    // DSH harness events.
    if (event.type === 'tool_call') toolCall(event.tool, event.callId, event.input)
    if (event.type === 'tool_result') toolResult(event.callId, text(event.result))
    // Claude SDK messages.
    const content = record(event.message) ? event.message.content : undefined
    if ((event.type === 'assistant' || event.type === 'user') && Array.isArray(content)) {
      for (const block of content) {
        if (!record(block)) continue
        if (block.type === 'tool_use') toolCall(block.name, block.id, block.input)
        if (block.type === 'tool_result') toolResult(block.tool_use_id, text(block.content))
      }
    }
  }
  return found
}

const urlPattern = /\bhttps?:\/\/[^\s"'<>`\\)\]}]+/gi
const hostPattern = /(?<![A-Za-z0-9.-])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]{0,61}[A-Za-z0-9](?![A-Za-z0-9-])/g

function flaggedDomain(host: string, domains: readonly string[]): string | undefined {
  const name = host.toLowerCase().replace(/\.$/, '')
  return domains.find(domain => name === domain || name.endsWith(`.${domain}`))
}

/** URLs in any text; bare host names too in commands and fetch inputs (for example `git clone git@host:...`). */
function domainMatches(kind: 'search-result' | 'fetch' | 'command', text: string, domains: readonly string[]) {
  const matches: { url: string, domain: string, at: number }[] = []
  const covered: [number, number][] = []
  for (const match of text.matchAll(urlPattern)) {
    const url = match[0].replace(/[.,;:!?]+$/, '')
    covered.push([match.index, match.index + url.length])
    let host: string
    try { host = new URL(url).hostname } catch { continue }
    const domain = flaggedDomain(host, domains)
    if (domain !== undefined) matches.push({ url, domain, at: match.index })
  }
  if (kind !== 'search-result') {
    for (const match of text.matchAll(hostPattern)) {
      if (covered.some(([start, end]) => match.index >= start && match.index < end)) continue
      const domain = flaggedDomain(match[0], domains)
      if (domain !== undefined) matches.push({ url: match[0].toLowerCase(), domain, at: match.index })
    }
  }
  return matches.sort((left, right) => left.at - right.at)
}

const notVisible = [
  'Search result URLs of Codex built-in web search: the CLI log records its queries and opened pages, not the results.',
  'Network access by programs that a command starts (package installs, scripts, git submodules): only the command text is recorded.',
  'Activity a native subagent does not forward to the parent agent log.',
  'Attempts without a captured agent log and the part of a log past its size limit (listed under attemptsWithoutLog and truncatedLogs).',
  'Work a fork inherited: its logs belong to the source audit; export that audit as well.',
  'Commands the framework runs itself (preflight, workspace preparation); they are not agent actions.',
]

// ---------------------------------------------------------------------------------------------
// benchmark:export: the scoreboard

/** Warning is the Ack3 scale's rating for an issue that cannot be exploited in the current code and configuration. */
export const SEVERITY_BUCKETS = ['Critical', 'High', 'Medium', 'Low', 'Warning', 'Informational'] as const
type SeverityBucket = (typeof SEVERITY_BUCKETS)[number] | 'missing'
type SeverityCounts = Record<SeverityBucket | 'total', number>

/** The first word of a report item's severity, case-insensitive; "Info" is Informational, anything else missing. */
export function severityBucket(severity: string): SeverityBucket {
  const word = (severity.trim().split(/\s+/)[0] ?? '').replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '').toLowerCase()
  if (word === 'info') return 'Informational'
  return SEVERITY_BUCKETS.find(bucket => bucket.toLowerCase() === word) ?? 'missing'
}

const severityCounts = (items: readonly { severity: string }[]): SeverityCounts => {
  const counts: SeverityCounts = { Critical: 0, High: 0, Medium: 0, Low: 0, Warning: 0, Informational: 0, missing: 0, total: items.length }
  for (const item of items) counts[severityBucket(item.severity)] += 1
  return counts
}

export function benchmarkSummary(input: AuditExportInput) {
  const { state, snapshot } = input
  const model = lineage(input)
  const { tasks, observations, reportItems, partial } = model
  const configuredPools = snapshot.configuration?.pools ?? []
  const poolIds = configuredPools.map(pool => pool.id)
  const families = [...new Set(configuredPools.map(familyOf))]
  const familyOfPool = (pool: string | null) => {
    const config = pool === null ? undefined : configuredPools.find(item => item.id === pool)
    return config === undefined ? null : familyOf(config)
  }
  // Lenses in priority order, then any seen only on a task; none in an audit without lenses.
  const lenses = [...new Set([...snapshot.configuration?.lenses ?? [],
    ...snapshot.waves.flatMap(wave => wave.tasks.flatMap(task => task.lens === undefined ? [] : [task.lens]))])]
  const discoveryStages = new Set(snapshot.stages.filter(stage => stage.kind === 'discovery').map(stage => stage.id))
  const discoveryWaves = snapshot.waves.filter(wave => discoveryStages.has(wave.stageId))

  // Tokens for any set of pools. Subscription pools (Codex, Claude) have no per-call price: their use is the
  // subscription readings. API-key pools (DSH) show the cost the engine recorded from the pool connection's
  // costRates (container/dsh-cost.mjs), or unknown with the reason.
  const usageRows = [...state.artifacts, ...state.rejectedAttempts]
  const rowPool = (row: { stageId: string, waveId: string, taskId: string }) => tasks.poolOf(row.stageId, row.waveId, row.taskId)
  const active = (usage: ProviderUsage) => usage.modelCalls > 0 || usage.inputTokens > 0 || usage.outputTokens > 0 || usage.costUsd > 0
  const recorded = (pools: readonly (string | null)[]) => {
    const rows = usageRows.filter(row => pools.includes(rowPool(row)))
    // A row without calls costs nothing, so only rows that did work decide whether the cost is complete.
    const usage = { ...sumRecordedUsage(rows.map(row => row.usage)),
      costAccountingComplete: rows.filter(row => active(row.usage)).every(row => row.usage.costAccountingComplete === true) }
    const taskKeys = new Set([...usageRows, ...admissions(state)].filter(row => pools.includes(rowPool(row)))
      .map(row => key(row.stageId, row.waveId, row.taskId)))
    return { usage, tasks: taskKeys.size, tokens: { modelCalls: usage.modelCalls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens ?? 0, cacheAccountingComplete: usage.cacheAccountingComplete ?? false } }
  }
  const poolCost = (pool: AuditPoolConfig, usage: ProviderUsage): { billing: 'subscription' | 'api', costUsd: number | null, costNote?: string } => {
    if (pool.backend === 'codex' || pool.backend === 'claude') return { billing: 'subscription', costUsd: null }
    if (usage.modelCalls > 0 && !record(pool.connection?.costRates)) {
      return { billing: 'api', costUsd: null, costNote: 'no costRates in the pool connection, so the engine recorded no cost' }
    }
    if (usage.costAccountingComplete === false) return { billing: 'api', costUsd: null, costNote: 'cost accounting incomplete: some calls were not priced' }
    return { billing: 'api', costUsd: Number(usage.costUsd.toFixed(12)) }
  }
  const poolSubscription = (pool: string) => subscriptionUsage(input.logs.filter(log => log.mode === 'captured'
    && tasks.poolOf(log.stageId, log.waveId, log.taskId) === pool))

  // Found: every group with an observation merged into the item. Unique: found by that group only, within one table.
  // Until the audit finishes, anything that needs severity or verification is null (not yet available).
  type Dimension = 'families' | 'pools' | 'lanes' | 'lenses'
  const found = (dimension: Dimension, group: string) => partial ? null
    : severityCounts(reportItems.filter(item => item.foundBy[dimension].includes(group)))
  const unique = (dimension: Dimension, group: string) => partial ? null
    : severityCounts(reportItems.filter(item => item.foundBy[dimension].length === 1 && item.foundBy[dimension][0] === group))
  // Refuted at any stage, each observation once: at synthesis, after negative review, or in its own verification.
  const reachedReview = (item: Observation) => keptPrimary(item) && item.decisions.length > 0
  const droppedByReview = (item: Observation) => reachedReview(item) && !item.keptByReview
  const refutedAnywhere = (item: Observation) => refutedAtSynthesis(item) || droppedByReview(item) || refutedOutcomes(item.verification)
  const raisedBy = (test: (task: FirstTask) => boolean) => observations.filter(item => item.firstTask !== null && test(item.firstTask))
  const reached = (raised: readonly Observation[]) => ({ synthesis: raised.filter(keptPrimary).length,
    negativeReview: raised.filter(item => item.keptByReview).length, verification: raised.filter(item => item.verification.length > 0).length,
    report: raised.filter(item => item.inReport).length })
  const groupBase = (raised: readonly Observation[], dimension: Dimension, group: string) => ({ observationsRaised: raised.length,
    reached: reached(raised), found: found(dimension, group), unique: unique(dimension, group),
    refuted: partial ? null : { count: raised.filter(refutedAnywhere).length, raised: raised.length } })

  const poolRows = configuredPools.map(pool => {
    const { usage, ...spent } = recorded([pool.id])
    return { pool: pool.id, family: familyOf(pool), ...groupBase(raisedBy(task => task.pool === pool.id), 'pools', pool.id),
      ...spent, ...poolCost(pool, usage), subscription: poolSubscription(pool.id) }
  })
  const familyRows = families.map(family => {
    const members = configuredPools.filter(pool => familyOf(pool) === family)
    const memberRows = poolRows.filter(row => row.family === family)
    const { usage: _usage, ...spent } = recorded(members.map(pool => pool.id))
    const unknown = memberRows.find(row => row.billing === 'api' && row.costUsd === null)
    return { family, backend: members[0]!.backend, model: members[0]!.model, pools: members.map(pool => pool.id),
      ...groupBase(raisedBy(task => task.family === family), 'families', family), ...spent,
      billing: memberRows[0]!.billing, costUsd: memberRows[0]!.billing === 'subscription' || unknown !== undefined ? null
        : Number(memberRows.reduce((total, row) => total + (row.costUsd ?? 0), 0).toFixed(12)),
      ...(unknown?.costNote === undefined ? {} : { costNote: unknown.costNote }),
      subscription: members.flatMap(pool => poolSubscription(pool.id).map(window => ({ pool: pool.id, ...window }))) }
  })
  const unattributed = usageRows.some(row => rowPool(row) === null && active(row.usage))
  const unpooled = unattributed ? (({ usage: _usage, ...spent }) => spent)(recorded([null])) : null
  const modelCalls = poolRows.reduce((total, row) => total + row.tokens.modelCalls, 0) + (unpooled?.tokens.modelCalls ?? 0)
  // API cost only when an API-key pool made calls; unknown when one of them has no known cost.
  const apiPools = poolRows.filter(row => row.billing === 'api' && row.tokens.modelCalls > 0)
  const unknownApi = apiPools.find(row => row.costUsd === null)
  const apiCost = apiPools.length === 0 ? {} : unknownApi !== undefined
    ? { apiCostUsd: null, apiCostNote: `unknown for pool ${unknownApi.pool}: ${unknownApi.costNote}` }
    : { apiCostUsd: Number(apiPools.reduce((total, row) => total + row.costUsd!, 0).toFixed(12)) }

  const references = verifiedReferences(model)
  const refutedReferences = references.filter(item => refutedOutcomes(item.outcomes))
  const atSynthesis = observations.filter(refutedAtSynthesis).length
  const afterReview = observations.filter(droppedByReview).length
  const report = {
    found: partial ? null : severityCounts(reportItems),
    unverified: partial ? null : reportItems.filter(item => !item.verified).length,
    unverifiedItems: partial ? null : reportItems.filter(item => !item.verified)
      .map(item => ({ heading: item.heading, severity: item.severity, reason: item.unverifiedReason })),
    refuted: { atSynthesis, afterReview, inVerification: partial ? null : refutedReferences.length,
      total: partial ? null : atSynthesis + afterReview + refutedReferences.length },
    refutedReferences: partial ? null : refutedReferences.map(item => ({ reference: item.reference, headings: item.headings })),
    unrecognizedSeverities: partial ? null : reportItems.filter(item => item.severity !== 'missing' && severityBucket(item.severity) === 'missing')
      .map(item => ({ heading: item.heading, severity: item.severity })),
  }

  const header = {
    auditId: input.auditId, experimentId: state.experimentId, status: state.status, partial, terminalReason: state.terminalReason,
    releaseDigest: state.releaseDigest,
    prompts: { main: snapshot.configuration?.promptDigest ?? null, pools: [...snapshot.configuration?.poolPrompts ?? []] },
    startedAt: snapshot.timing?.startedAt ?? null, endedAt: snapshot.timing?.finishedAt ?? null,
    wallTimeMs: snapshot.timing?.finishedAt ? snapshot.timing.elapsedMs ?? null : null, modelCalls, ...apiCost, lenses,
    pools: configuredPools.map(pool => {
      const lanes = new Map<string, string[]>()
      for (const wave of discoveryWaves) for (const task of wave.tasks) {
        if (task.modelPool !== pool.id || task.promptKind !== 'research') continue
        const roles = lanes.get(task.agentId) ?? []
        if (!roles.includes(task.role)) roles.push(task.role)
        lanes.set(task.agentId, roles)
      }
      const waves = discoveryWaves.filter(wave => wave.tasks.some(task => task.modelPool === pool.id))
      return { id: pool.id, family: familyOf(pool), backend: pool.backend, model: pool.model,
        ...(pool.provider === undefined ? {} : { provider: pool.provider }), agents: pool.agents,
        lanes: [...lanes].map(([lane, roles]) => ({ lane, roles })),
        discoveryWaves: { configured: waves.length, completed: waves.filter(wave => wave.status === 'complete').length } }
    }),
  }
  const laneIds = [...new Map(observations.filter(item => item.firstTask?.lane != null)
    .map(item => [item.firstTask!.lane!, item.firstTask!.pool])).entries()]

  const stages = snapshot.stages.map(stage => ({ id: stage.id, kind: stage.kind, startedAt: stage.timing?.startedAt ?? null,
    endedAt: stage.timing?.finishedAt ?? null, wallTimeMs: stage.timing?.finishedAt ? stage.timing.elapsedMs ?? null : null }))

  const searchBuckets = (group: (log: AuditAttemptLog) => string | null, order: readonly string[], label: 'pool' | 'stage') => {
    const buckets = new Map<string, { succeeded: number, failed: number, unfinished: number, attemptsRead: number, attemptsWithoutLog: number }>()
    for (const log of input.logs) {
      const name = group(log) ?? '(none)'
      const bucket = buckets.get(name) ?? { succeeded: 0, failed: 0, unfinished: 0, attemptsRead: 0, attemptsWithoutLog: 0 }
      if (log.mode !== 'captured') bucket.attemptsWithoutLog += 1
      else {
        const counts = searchCounts(log.stdout)
        bucket.attemptsRead += 1
        bucket.succeeded += counts.succeeded
        bucket.failed += counts.failed
        bucket.unfinished += counts.unfinished
      }
      buckets.set(name, bucket)
    }
    const names = [...order.filter(name => buckets.has(name)), ...[...buckets.keys()].filter(name => !order.includes(name))]
    return names.map(name => ({ [label]: name, ...buckets.get(name)! }))
  }
  const searches = {
    byPool: searchBuckets(log => tasks.poolOf(log.stageId, log.waveId, log.taskId), poolIds, 'pool'),
    byStage: searchBuckets(log => log.stageId, snapshot.stages.map(stage => stage.id), 'stage'),
  }

  const rejections = state.rejectedAttempts
  const reliabilityFor = (pool: string | null) => {
    const correctionTurns: Record<string, number> = {}
    for (const admission of admissions(state)) {
      if (admission.formatRepairOrdinal === undefined || tasks.poolOf(admission.stageId, admission.waveId, admission.taskId) !== pool) continue
      const source = rejections.find(rejection => rejection.stageId === admission.stageId && rejection.waveId === admission.waveId
        && rejection.taskId === admission.taskId && rejection.outputDigest !== null
        && rejection.outputDigest === admission.formatRepairSourceDigest)
      increment(correctionTurns, source === undefined ? 'unknown' : correctionReason(source.diagnostics))
    }
    const retries: Record<string, number> = {}
    const retriedTasks = new Set<string>()
    for (const rejection of rejections) {
      if (rejection.outputDigest !== null || tasks.poolOf(rejection.stageId, rejection.waveId, rejection.taskId) !== pool) continue
      increment(retries, retryReason(rejection))
      retriedTasks.add(rejection.taskId)
    }
    const failed = state.journal.filter(event => event.type === 'task.failed' && record(event.payload)
      && typeof event.payload.taskId === 'string' && tasks.poolOfTask(event.payload.taskId) === pool)
      .map(event => {
        const payload = event.payload as Record<string, unknown>
        return { taskId: String(payload.taskId), category: typeof payload.category === 'string' ? payload.category : null,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : null, error: String(payload.error ?? '') }
      })
    const blocked = (snapshot.control?.blockedTasks ?? []).filter(task => tasks.poolOfTask(task.taskId) === pool)
      .map(task => ({ taskId: task.taskId, category: task.category, message: task.message }))
    const unavailable = state.artifacts.filter(artifact => artifact.status === 'additive-unavailable'
      && tasks.poolOf(artifact.stageId, artifact.waveId, artifact.taskId) === pool)
      .map(artifact => ({ taskId: artifact.taskId, reason: artifact.unavailableReason ?? 'not recorded' }))
    return { pool, correctionTurns, retries, retriedTasks: [...retriedTasks].sort(), failed, blocked, unavailable }
  }
  const reliability = { byPool: [...poolIds, ...(unattributed ? [null] : [])].map(reliabilityFor) }

  const withoutLog = input.logs.filter(log => log.mode !== 'captured').map(log => ({ taskId: log.taskId, stageId: log.stageId,
    waveId: log.waveId, attempt: log.attempt, mode: log.mode, ...(log.error === undefined ? {} : { error: log.error }) }))
  const truncatedLogs = input.logs.filter(log => log.mode === 'captured' && (log.truncated || !log.complete))
    .map(log => ({ taskId: log.taskId, stageId: log.stageId, waveId: log.waveId, attempt: log.attempt }))
  const inheritedAttempts = usageRows.filter(row => row.execution !== undefined && row.execution.runId !== state.runId).length
  const logCoverage = { attempts: input.logs.length, captured: input.logs.length - withoutLog.length,
    withoutLog: withoutLog.length, truncated: truncatedLogs.length, inheritedRecordsNotRead: inheritedAttempts }

  let domainFlags = null
  if (input.flagDomains !== null) {
    const domains = [...input.flagDomains]
    const seen = new Set<string>()
    const hits: { taskId: string, stageId: string, waveId: string, attempt: number | null, pool: string | null,
      kind: 'search-result' | 'fetch' | 'command', url: string, domain: string }[] = []
    for (const log of input.logs) {
      if (log.mode !== 'captured') continue
      const pool = tasks.poolOf(log.stageId, log.waveId, log.taskId)
      for (const reference of logReferences(log.stdout)) {
        for (const match of domainMatches(reference.kind, reference.text, domains)) {
          const identity = key(log.attemptId ?? `${log.taskId}/${log.attempt}`, reference.kind, match.url)
          if (seen.has(identity)) continue
          seen.add(identity)
          hits.push({ taskId: log.taskId, stageId: log.stageId, waveId: log.waveId, attempt: log.attempt, pool,
            kind: reference.kind, url: match.url, domain: match.domain })
        }
      }
    }
    domainFlags = { domains, hits, attemptsWithoutLog: withoutLog, truncatedLogs, inheritedRecordsNotRead: inheritedAttempts }
  }

  return {
    schemaVersion: 2 as const,
    generatedAt: input.generatedAt,
    header, report,
    families: familyRows,
    pools: poolRows,
    lenses: (lenses.length === 0 ? [] : [...lenses, NO_LENS]).map(lens => {
      const { observationsRaised, found: lensFound, unique: lensUnique } = groupBase(raisedBy(task => lensOf(task) === lens), 'lenses', lens)
      return { lens, observationsRaised, found: lensFound, unique: lensUnique }
    }),
    lanes: laneIds.map(([lane, pool]) => ({ lane, pool, observationsRaised: raisedBy(task => task.lane === lane).length,
      found: found('lanes', lane), unique: unique('lanes', lane) })),
    ...(unpooled === null ? {} : { unpooled }),
    stages, total: { startedAt: header.startedAt, endedAt: header.endedAt, wallTimeMs: header.wallTimeMs },
    searches, reliability, domainFlags, logCoverage, notVisible,
    limitations: [
      ...(partial ? [`The audit is ${state.status}: this is a partial snapshot; severity and verification-dependent counts are null (not yet available).`] : []),
      'Severity: the first word after the first "Severity:" line of a report item (Critical, High, Medium, Low, Warning, Informational or Info, any case); anything else counts as missing and is listed under report.unrecognizedSeverities.',
      'Found: a report item counts as found by every family, pool, lane and lens with an observation that synthesis or coverage merged into one of its references. Unique: found by one group only, within each table.',
      ...(lenses.length === 0 ? [] : ['Per lens, an observation counts under the lens of the task that raised it; tasks without a lens count under "none".']),
      'Unverified: a report item with no outcome that is both reproduced and supported.',
      'Refuted: observations refuted at synthesis, observations kept by synthesis that no reviewer kept, and verified references whose exploitability is refuted with none supported, whatever heading discusses them; each once. Per family: its observations refuted at any of those stages, out of all it raised.',
      'False findings here are what the audit itself refuted. Real false positives are known only after scoring the findings export (answerKeyId column).',
      'Searches, subscription usage and domain flags come from the stored agent logs; attempts without a captured log are counted under logCoverage, not as zero.',
      'Codex built-in web searches are counted from the CLI events; the receipt also checks the session journal, which the log does not hold.',
      'Subscription usage is the first and last reading the runner logged per account window; a Codex reading is taken after each launch, so the first one already includes that launch. Equal readings show <1%: readings are whole percentages.',
      'Subscription windows are per account: other use of the same account during the run (another audit, a person) is included.',
      'Cost: subscription pools (Codex, Claude) show no USD; their use is the subscription readings. API-key pools show the cost the engine recorded from the pool connection\'s costRates, an estimate rather than an invoice, or unknown with the reason.',
    ],
  }
}

// ---------------------------------------------------------------------------------------------
// The scoreboard as Markdown (benchmark-<id>.md, also printed)

const DASH = '—'
const duration = (ms: number | null) => {
  if (ms === null) return DASH
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const seconds = Math.round(ms / 1000)
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`
  return `${Math.floor(seconds / 3_600)} h ${Math.floor((seconds % 3_600) / 60)} min`
}
const money = (usd: number | null) => usd === null ? DASH : `$${usd.toFixed(2)}`
const cell = (text: string | number) => String(text).replaceAll('|', '\\|').replaceAll('\n', ' ')
const tableRow = (cells: readonly (string | number)[]) => `| ${cells.map(cell).join(' | ')} |`
const table = (header: readonly string[], rows: readonly (readonly (string | number)[])[]) =>
  [tableRow(header), tableRow(header.map(() => '---')), ...rows.map(tableRow)].join('\n')
const numberWords: Readonly<Record<string, string>> = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' }
/** "five_hour" and "300-minutes" both read "5-hour". */
const windowLabel = (name: string) => {
  const minutes = name.match(/^(\d+)-minutes$/)?.[1]
  if (minutes !== undefined) {
    const value = Number(minutes)
    return value % 1_440 === 0 ? `${value / 1_440}-day` : value % 60 === 0 ? `${value / 60}-hour` : `${value}-minute`
  }
  return name.split('_').map(part => numberWords[part] ?? part).join('-')
}
const shortReason: Readonly<Record<string, string>> = { 'window reset between the observations': 'window reset',
  'reset time not reported': 'no reset time', 'Claude account switched during the run': 'account switched' }
/** "5-hour +12%"; an unchanged window of a pool that made calls reads "<1%" (readings are whole percentages). */
const usageText = (windows: readonly { window: string, usedPercentDifference: number | null, reason?: string }[], modelCalls: number) =>
  windows.map(window => `${windowLabel(window.window)} ${window.usedPercentDifference === null
    ? `not comparable (${shortReason[window.reason ?? ''] ?? window.reason ?? 'unknown'})`
    : window.usedPercentDifference === 0 && modelCalls > 0 ? '<1%'
      : `${window.usedPercentDifference >= 0 ? '+' : ''}${Number(window.usedPercentDifference.toFixed(1))}%`}`).join(', ')
const NO_READINGS = 'no readings'

export function benchmarkMarkdown(summary: ReturnType<typeof benchmarkSummary>): string {
  const { header, report } = summary
  const missingColumn = report.found !== null && report.found.missing > 0
  // Warning (Ack3 scale) gets a column only when an item uses it, so other scoreboards are unchanged.
  const warningColumn = report.found !== null && report.found.Warning > 0
  const severityNames = ['Critical', 'High', 'Medium', 'Low', ...(warningColumn ? ['Warning'] : []), 'Info', ...(missingColumn ? ['Missing'] : [])]
  const bucketsShown: readonly (SeverityBucket | 'total')[] = [...SEVERITY_BUCKETS.filter(bucket => bucket !== 'Warning' || warningColumn),
    ...(missingColumn ? ['missing' as const] : []), 'total']
  const pair = (foundCounts: SeverityCounts | null, uniqueCounts: SeverityCounts | null) =>
    bucketsShown.map(bucket => foundCounts === null || uniqueCounts === null ? DASH : `${foundCounts[bucket]} (${uniqueCounts[bucket]})`)
  const refutedOf = (refuted: { count: number, raised: number } | null) => refuted === null ? DASH : `${refuted.count} of ${refuted.raised}`
  const groupColumns = [...severityNames, 'Total']
  // No USD for subscription pools; an API-key pool shows its recorded cost, or unknown.
  const costCell = (row: { billing: 'subscription' | 'api', costUsd: number | null }) =>
    row.billing === 'subscription' ? 'subscription' : row.costUsd === null ? 'unknown' : money(row.costUsd)
  const poolUse = (pool: (typeof summary.pools)[number]) =>
    usageText(pool.subscription, pool.tokens.modelCalls) || (pool.billing === 'subscription' ? NO_READINGS : DASH)
  const familyUse = (family: (typeof summary.families)[number]) => {
    const members = summary.pools.filter(pool => family.pools.includes(pool.pool))
    const texts = members.map(poolUse)
    return members.length === 1 || texts.every(text => text === texts[0]) && (texts[0] === NO_READINGS || texts[0] === DASH)
      ? texts[0] ?? DASH : members.map((pool, index) => `${pool.pool}: ${texts[index]}`).join('; ')
  }
  const apiCost = 'apiCostUsd' in header ? `API cost ${header.apiCostUsd === null ? 'unknown' : money(header.apiCostUsd)}` : null
  const lines = [
    `# Benchmark ${header.auditId}`, '',
    [`Audit ${header.auditId}`, `${header.status}${header.partial ? ` (partial snapshot: ${DASH} means not yet available)` : ''}`,
      `wall time ${duration(header.wallTimeMs)}`, ...(apiCost === null ? [] : [apiCost]),
      `${header.modelCalls} model call${header.modelCalls === 1 ? '' : 's'}`].join(' · '), '',
    '## Report', '',
    table([...severityNames, 'Total', 'Unverified', 'Refuted'], [report.found === null
      ? [...bucketsShown.map(() => DASH), DASH, DASH]
      : [...bucketsShown.map(bucket => report.found![bucket]), report.unverified ?? DASH, report.refuted.total ?? DASH]]), '',
    `Refuted: ${report.refuted.atSynthesis} at synthesis, ${report.refuted.afterReview} after negative review, `
      + `${report.refuted.inVerification ?? DASH} in verification.`, '',
    '## Per family: found (unique)', '',
    table(['Family', ...groupColumns, 'Refuted', 'Cost', 'Subscription used'],
      summary.families.map(family => [family.family, ...pair(family.found, family.unique), refutedOf(family.refuted), costCell(family),
        familyUse(family)])),
  ]
  if (summary.families.some(family => family.pools.length > 1)) {
    lines.push('', '## Per pool: found (unique among pools)', '',
      table(['Pool', ...groupColumns, 'Refuted', 'Cost', 'Subscription used'], summary.pools.map(pool =>
        [pool.pool, ...pair(pool.found, pool.unique), refutedOf(pool.refuted), costCell(pool), poolUse(pool)])))
  }
  if (summary.lenses.length > 0) {
    lines.push('', '## Per lens: found (unique among lenses)', '',
      table(['Lens', ...groupColumns], summary.lenses.map(lens => [lens.lens, ...pair(lens.found, lens.unique)])))
  }
  const searched = summary.searches.byPool.reduce((total, pool) => ({ succeeded: total.succeeded + pool.succeeded,
    failed: total.failed + pool.failed }), { succeeded: 0, failed: 0 })
  const corrections = summary.reliability.byPool.reduce((total, pool) => total + Object.values(pool.correctionTurns).reduce((sum, count) => sum + count, 0), 0)
  const failedTasks = summary.reliability.byPool.reduce((total, pool) => total + pool.failed.length, 0)
  lines.push('',
    `Stages: ${summary.stages.map(stage => `${stage.id} ${duration(stage.wallTimeMs)}`).join(' · ')}`, '',
    `Other: searches ${searched.succeeded} succeeded, ${searched.failed} failed · correction turns ${corrections} · failed tasks ${failedTasks}`
      + ` · flagged-domain hits${summary.domainFlags === null ? ': not checked' : ` ${summary.domainFlags.hits.length}`}`, '',
    `Notes: definitions, gaps and caveats are under \`limitations\` and \`notVisible\` in benchmark-${header.auditId}.json; `
      + 'per-item detail is in the findings export.')
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------------------------
// Reading (GET only)

type Fetch = (input: string, init?: RequestInit) => Promise<Response>

async function poolMap<T>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<void>) {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      await work(items[index]!, index)
    }
  }))
}

/** Reads one audit through the operator's control API. Sends GET requests only and never prints the token. */
export async function collectAuditInput(options: {
  endpoint: string, token: string, auditId: string, readLogs: boolean, fetch?: Fetch, concurrency?: number, onProgress?: (line: string) => void
}): Promise<{ state: AuditState, snapshot: AuditSnapshot, report: AuditReport | null, logs: AuditAttemptLog[] }> {
  if (!auditIdPattern.test(options.auditId)) throw new Error('audit ID must be a valid run ID')
  const fetcher: Fetch = options.fetch ?? fetch
  const endpoint = options.endpoint.replace(/\/$/, '')
  const auditPath = encodeURIComponent(options.auditId)
  const get = async (path: string) => {
    const response = await fetcher(`${endpoint}${path}`, { method: 'GET', headers: { authorization: `Bearer ${options.token}` } })
    const text = await response.text()
    if (response.status === 401 || response.status === 403) throw new Error(`control API ${response.status}: check CONTROL_API_TOKEN`)
    let body: unknown = null
    try { body = JSON.parse(text) } catch { /* reported below */ }
    const error = record(body) && typeof body.error === 'string' ? body.error : text.slice(0, 200)
    return { ok: response.ok && body !== null, status: response.status, body, error }
  }
  const required = async (path: string) => {
    const result = await get(path)
    if (!result.ok) throw new Error(`control API ${result.status} for ${path}: ${result.error}`)
    return result.body
  }
  const run = await required(`/v1/runs/${auditPath}`)
  if (!record(run) || !record(run.state)) throw new Error('the audit has no saved state yet')
  const state = run.state as unknown as AuditState
  if (!Array.isArray(state.artifacts) || !Array.isArray(state.rejectedAttempts) || !Array.isArray(state.journal)) {
    throw new Error('the audit state has an unexpected shape')
  }
  const snapshot = await required(`/v1/monitor/runs/${auditPath}`)
  if (!record(snapshot) || !Array.isArray(snapshot.stages) || !Array.isArray(snapshot.waves)) {
    throw new Error('the dashboard view has an unexpected shape')
  }
  // The final report: the reporter output that final custody names, else the latest accepted reporter output.
  const accepted = state.artifacts.filter(artifact => artifact.status === 'accepted')
  const reportDigest = accepted.map(artifact => artifact.protocol.finalCustody?.sourceReportArtifactDigest).find(value => value !== undefined)
    ?? accepted.findLast(artifact => artifact.protocol.reportSections !== undefined || artifact.files?.includes('finding-draft.md') === true)?.contentDigest
  let report: AuditReport | null = null
  if (reportDigest !== undefined) {
    const files = await required(`/v1/monitor/runs/${auditPath}/artifacts/${encodeURIComponent(reportDigest)}`)
    const markdown = record(files) && record(files.files) ? files.files['finding-draft.md'] : undefined
    if (typeof markdown !== 'string') throw new Error('the final report has no finding-draft.md')
    report = { markdown, artifactDigest: reportDigest }
  }
  if (!options.readLogs) return { state, snapshot: snapshot as unknown as AuditSnapshot, report, logs: [] }
  const tasks = new Map<string, { stageId: string, waveId: string, taskId: string }>()
  for (const admission of admissions(state)) {
    const name = key(admission.stageId, admission.waveId, admission.taskId)
    if (!tasks.has(name)) tasks.set(name, { stageId: admission.stageId, waveId: admission.waveId, taskId: admission.taskId })
  }
  const list = [...tasks.values()]
  const results: AuditAttemptLog[][] = []
  let done = 0
  await poolMap(list, options.concurrency ?? 4, async (task, index) => {
    results[index] = await attemptLogs(task)
    done += 1
    options.onProgress?.(`read logs ${done}/${list.length}: ${task.taskId}`)
  })
  return { state, snapshot: snapshot as unknown as AuditSnapshot, report, logs: results.flat() }

  async function attemptLogs(task: { stageId: string, waveId: string, taskId: string }): Promise<AuditAttemptLog[]> {
    const path = (attempt: string | null, offset: number) => {
      const query = new URLSearchParams({ stage: task.stageId, wave: task.waveId, offset: String(offset) })
      if (attempt !== null) query.set('attempt', attempt)
      return `/v1/monitor/runs/${auditPath}/agents/${encodeURIComponent(task.taskId)}?${query}`
    }
    const failed = (attemptId: string | null, attempt: number | null, status: number, error: string): AuditAttemptLog =>
      ({ ...task, attemptId, attempt, mode: 'unreadable', complete: false, truncated: false, stdout: '', error: `HTTP ${status}: ${error}` })
    const first = await get(path(null, 0))
    if (!first.ok || !record(first.body)) return [failed(null, null, first.status, first.error)]
    const listed = Array.isArray(first.body.attempts) ? first.body.attempts.filter(record)
      .filter(item => typeof item.id === 'string' && typeof item.attempt === 'number') as { id: string, attempt: number }[] : []
    if (listed.length === 0) {
      return [{ ...task, attemptId: null, attempt: null, mode: 'not-recorded', complete: false, truncated: false, stdout: '' }]
    }
    const results: AuditAttemptLog[] = []
    for (const attempt of listed.toSorted((left, right) => left.attempt - right.attempt)) {
      results.push(await readAttempt(attempt, first.body.selectedAttempt === attempt.id ? first.body : null))
    }
    return results

    /** Pages through one attempt's stored log, 8 chunks per request, as the dashboard does. */
    async function readAttempt(attempt: { id: string, attempt: number }, firstPage: Record<string, unknown> | null) {
      let body = firstPage
      let stdout = ''
      let offset = 0
      for (;;) {
        if (body === null) {
          const page = await get(path(attempt.id, offset))
          if (!page.ok || !record(page.body)) return failed(attempt.id, attempt.attempt, page.status, page.error)
          body = page.body
        }
        const logs = record(body.logs) ? body.logs : {}
        for (const event of Array.isArray(logs.events) ? logs.events : []) {
          if (record(event) && event.stream === 'stdout' && typeof event.text === 'string') stdout += event.text
        }
        const nextOffset = Number(logs.nextOffset), chunkCount = Number(logs.chunkCount)
        if (Number.isSafeInteger(nextOffset) && nextOffset < chunkCount && nextOffset > offset) {
          offset = nextOffset
          body = null
          continue
        }
        const mode = ['captured', 'stderr-tail-only', 'not-recorded'].includes(String(logs.mode))
          ? logs.mode as AuditAttemptLog['mode'] : 'unreadable'
        return { ...task, attemptId: attempt.id, attempt: attempt.attempt, mode, complete: logs.complete === true,
          truncated: logs.truncated === true, stdout } satisfies AuditAttemptLog
      }
    }
  }
}
