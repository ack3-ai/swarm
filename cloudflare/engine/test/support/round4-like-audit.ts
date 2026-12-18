import type { ProviderUsage } from '../../src/contracts.js'
import { claudeSubscriptionLimits } from '../../container/subscription-limits.mjs'
import type { AuditAttemptLog, AuditExportInput, AuditSnapshot, AuditState } from '../../tools/audit-export-lib.js'

// An audit shaped like the round-4 test run: two pools of one model family (pool-a with lenses, pool-b
// without), 28 observations (11 refuted at synthesis, the other 17 all kept by review), three report items,
// and C-3, whose exploit verification refuted, discussed only under "## Coverage and uncertainty".
// The round-5 variant adds what round 5 showed: negative review overturns one synthesis refutation (an
// edge-values observation) into C-1, and pool-a's weekly window reads the same before and after.

const usage = (modelCalls: number, inputTokens: number, outputTokens: number, cachedInputTokens: number): ProviderUsage => ({
  modelCalls, inputTokens, outputTokens, costUsd: 0, rawInputTokens: inputTokens + cachedInputTokens, cachedInputTokens,
  cacheAccountingComplete: true, costAccountingComplete: false })
const zero = usage(0, 0, 0, 0)
const accepted = (stageId: string, waveId: string, taskId: string, protocol: object, used = zero, extra: object = {}) =>
  ({ stageId, waveId, taskId, status: 'accepted' as const, model: 'model-c', protocol, usage: used, execution: { runId: 'r4-like' }, ...extra })

// Research tasks in acceptance order: pool-b's wave 0 was accepted first, so it is the first finder of C-1 and C-2.
// Each observation names the reference synthesis gives it, or null when synthesis refuted it.
const research: { pool: 'pool-a' | 'pool-b', wave: number, lane: number, lens?: string, observations: (string | null)[] }[] = [
  { pool: 'pool-b', wave: 0, lane: 1, observations: ['C-1', 'C-2', 'C-3', null] },
  { pool: 'pool-b', wave: 0, lane: 2, observations: ['C-1', 'C-3', null] },
  { pool: 'pool-a', wave: 0, lane: 1, lens: 'trust-boundaries', observations: ['C-1', 'C-2', null] },
  { pool: 'pool-a', wave: 0, lane: 2, lens: 'state-order', observations: ['C-1', 'C-2', null, null] },
  { pool: 'pool-b', wave: 1, lane: 1, observations: ['C-2', null] },
  { pool: 'pool-b', wave: 1, lane: 2, observations: ['C-1', 'C-2', 'C-1'] },
  { pool: 'pool-a', wave: 1, lane: 1, lens: 'edge-values', observations: ['C-4', null, null, null] },
  { pool: 'pool-a', wave: 1, lane: 2, lens: 'trust-boundaries', observations: ['C-1', null, null] },
]
const taskId = (task: (typeof research)[number]) => `${task.pool}-wave-${task.wave}-research-${task.lane}`
const observationsOf = research.map(task => task.observations.map((reference, index) =>
  ({ id: `OBS-${task.pool.toUpperCase()}-W${task.wave}-R${task.lane}-${index + 1}`, reference })))
const coverage = [{ id: 'OPEN-OBS-1', reference: 'REF-OPEN-2' }, { id: 'OPEN-OBS-2', reference: 'REF-OPEN-3' }]
const all = [...observationsOf.flat(), ...coverage]
const RESTORED = 'OBS-POOL-A-W1-R1-2'
/** Each observation with its reference after negative review: the synthesis one, or C-1 for the restored one in round 5. */
const afterReview = (round5: boolean) => all.map(item => ({ ...item, final: item.reference ?? (round5 && item.id === RESTORED ? 'C-1' : null) }))

const headings = { 'C-1': '## Report item C-1 and REF-OPEN-2', 'REF-OPEN-2': '## Report item C-1 and REF-OPEN-2',
  'C-2': '## Report item C-2 and REF-OPEN-3', 'REF-OPEN-3': '## Report item C-2 and REF-OPEN-3',
  'C-4': '## Report item C-4', 'C-3': '## Coverage and uncertainty' } as Readonly<Record<string, string>>
const linksFor = (round5: boolean) => afterReview(round5).flatMap(item => item.final === null ? []
  : [{ observationId: item.id, reference: item.final, section: headings[item.final]! }])
const report = ['# Audit report', '', '## In scope', '', 'src/Vault.sol', '',
  '## Report item C-1 and REF-OPEN-2', '', 'Severity: High', '', 'Anyone can call setFee.', '',
  '## Report item C-2 and REF-OPEN-3', '', 'Severity: Medium', '', 'sweepFees takes deposits.', '',
  '## Report item C-4', '', 'Severity: Low', '', 'A small deposit pays no fee.', '',
  '## Coverage and uncertainty', '', 'C-3: transfer forwards only 2300 gas; verification refuted the exploit.', ''].join('\n')

// 14 model calls: pool-a ran recon, its 4 research tasks and every later stage (10); pool-b its 4 research tasks.
const researchUse = (pool: string) => pool === 'pool-b' ? usage(1, 20_000, 5_500, 120_000) : usage(1, 19_000, 5_000, 110_000)
const laterUse = usage(1, 19_000, 5_000, 110_000)
const reportDigest = 'f'.repeat(64)

const stateFor = (round5: boolean): AuditState => {
  const reviewed = afterReview(round5), links = linksFor(round5)
  const kept = reviewed.filter(item => item.final !== null) as { id: string, final: string }[]
  return {
  runId: round5 ? 'r5-like' : 'r4-like', experimentId: 'round4-like', status: 'completed', terminalReason: null, releaseDigest: 'c'.repeat(64),
  artifacts: [
    accepted('recon', 'recon', 'recon', { recon: { researchQueries: ['vault fee'] } }, usage(1, 16_682, 7_180, 158_035)),
    ...research.map((task, index) => accepted('discovery', `wave-${task.wave}`, taskId(task), { research: { role: 'researcher',
      buildsOn: 'none', materialHighCriticalDelta: false, observations: observationsOf[index]!.map(item => ({ id: item.id,
        statement: `Finding for ${item.reference ?? 'nothing'}`, conditions: [], consequence: 'Loss', evidence: ['src/Vault.sol'] })) } },
    researchUse(task.pool))),
    accepted('synthesis', 'synthesis', 'synthesizer', { synthesisDispositions: observationsOf.flat().map(item => item.reference === null
      ? { id: item.id, disposition: 'refuted', reference: 'none', rationale: 'Does not hold.' }
      : { id: item.id, disposition: 'candidate', reference: item.reference, rationale: 'Holds.' }) }, laterUse),
    accepted('coverage', 'independent-coverage', 'challenge-open-adversarial', { challengeObservations: coverage.map(item => ({
      id: item.id, disposition: 'candidate', reference: item.reference, rationale: `Coverage ${item.reference}`,
      perspective: 'open-adversarial', referenceEvidence: 'src/Vault.sol' })) }, laterUse),
    accepted('negative-review', 'disposition-review', 'negative-review-primary', { reviewDecisions: reviewed.map(item => ({
      observationId: item.id, action: item.reference === null && item.final !== null ? 'overturn' : 'uphold',
      finalDisposition: item.final === null ? 'refuted' : 'candidate', finalReference: item.final ?? 'none', rationale: 'Checked.' })) }, laterUse),
    accepted('verification', 'all-eligible-references', 'verifier', { verificationOutcomes: [...new Set(kept.map(item => item.final))]
      .map(reference => ({ reference, observationIds: kept.filter(item => item.final === reference).map(item => item.id),
        behavior: 'reproduced', exploitability: reference === 'C-3' ? 'refuted' : 'supported', evidenceMethod: 'fresh-execution',
        evidence: 'Test run.' })) }, laterUse),
    accepted('reporting', 'final-report', 'reporter', { retainedReferences: [...new Set(kept.map(item => item.final))].toSorted(),
      reportSections: links }, laterUse, { contentDigest: reportDigest, files: ['finding-draft.md'] }),
    accepted('reporting', 'deterministic-final-seal', 'seal-final', { finalCustody: { schemaVersion: 1,
      sourceReportArtifactDigest: reportDigest, negativeReviewUnionArtifactDigest: null, retainedReferences: [],
      decisionDissentObservationIds: [], observations: reviewed.map(item => ({ observationId: item.id, observationDigest: '1'.repeat(64),
        primaryDispositionDigest: '2'.repeat(64), reportSections: links.filter(link => link.observationId === item.id),
        retainedReferences: item.final === null ? [] : [item.final], decisionDissent: false })) } }),
  ],
  rejectedAttempts: [],
  journal: [
    ['recon', 'recon', 'recon'], ...research.map(task => ['discovery', `wave-${task.wave}`, taskId(task)]),
    ['synthesis', 'synthesis', 'synthesizer'], ['coverage', 'independent-coverage', 'challenge-open-adversarial'],
    ['negative-review', 'disposition-review', 'negative-review-primary'], ['verification', 'all-eligible-references', 'verifier'],
    ['reporting', 'final-report', 'reporter'],
  ].map(([stageId, waveId, task]) => ({ type: 'agent.attempt-admitted', payload: { stageId, waveId, taskId: task, attempt: 1 } })),
  }
}

// Stage wall times of the round-4 run: preflight 30.1 s, recon 65.6 s, discovery 7 min 13 s, synthesis 79.6 s,
// coverage 65.9 s, negative review 96.6 s, verification 94.9 s, reporting 83.0 s; the run 16 min 5.129 s.
const start = Date.parse('2026-11-17T13:40:08.000Z')
const spans = [['preflight', 30_100], ['recon', 65_600], ['discovery', 433_000], ['synthesis', 79_600], ['coverage', 65_900],
  ['negative-review', 96_600], ['verification', 94_900], ['reporting', 83_000]] as const
const at = (ms: number) => new Date(ms).toISOString()
let clock = start
const stages = spans.map(([id, ms]) => {
  const stage = { id, kind: id, timing: { startedAt: at(clock), finishedAt: at(clock + ms), elapsedMs: ms } }
  clock += ms
  return stage
})
const view = (task: string, agentId: string, modelPool: string | undefined, promptKind: string, lens?: string) =>
  ({ taskId: task, agentId, ...(modelPool === undefined ? {} : { modelPool }), role: 'researcher', promptKind,
    ...(lens === undefined ? {} : { lens }), model: 'model-c', provider: 'claude' })
const later = (stageId: string, waveId: string, task: string, promptKind: string, pool: string | undefined = 'pool-a') =>
  ({ id: waveId, stageId, status: 'complete', tasks: [view(task, task, pool, promptKind)] })

const snapshot: AuditSnapshot = {
  timing: { startedAt: at(start), finishedAt: at(start + 965_129), elapsedMs: 965_129 },
  stages,
  waves: [
    later('recon', 'recon', 'recon', 'recon'),
    ...research.map(task => ({ id: `wave-${task.wave}@${task.pool}`, sourceWaveId: `wave-${task.wave}`, stageId: 'discovery',
      status: 'complete', tasks: [view(taskId(task), `${task.pool}-research-${task.lane}`, task.pool, 'research', task.lens)] })),
    later('synthesis', 'synthesis', 'synthesizer', 'synthesis'),
    later('coverage', 'independent-coverage', 'challenge-open-adversarial', 'coverage-challenge'),
    later('coverage', 'coverage-union', 'coverage-union', 'coverage-union', undefined),
    later('negative-review', 'disposition-review', 'negative-review-primary', 'negative-review'),
    later('verification', 'all-eligible-references', 'verifier', 'verification'),
    later('reporting', 'final-report', 'reporter', 'reporting'),
  ],
  control: { blockedTasks: [] },
  configuration: {
    promptDigest: 'd'.repeat(64), poolPrompts: [{ pool: 'pool-a', digest: 'a'.repeat(64) }],
    lenses: ['trust-boundaries', 'state-order', 'edge-values'],
    pools: [{ id: 'pool-a', backend: 'claude', model: 'model-c', agents: 2 }, { id: 'pool-b', backend: 'claude', model: 'model-c', agents: 2 }],
  },
}

// Claude readings in the SDK's real shape, parsed by the runner's own parser. pool-a's account goes from 31% to 43%
// of its five-hour window and 12% to 14% of its week (54% to 54% in round 5); pool-b's account 5% to 9%, and its
// weekly window reset.
const hour = Date.parse('2026-11-17T17:00:00.000Z') / 1000, week = Date.parse('2026-11-20T00:00:00.000Z') / 1000
const reading = (minute: number, fiveHour: number, sevenDay: number, weekReset = week) => JSON.stringify({ type: 'subscription_limits',
  limits: claudeSubscriptionLimits({ status: 'allowed', resetsAt: hour, rateLimitType: 'five_hour', unifiedWindows: {
    five_hour: { utilization: fiveHour, resetsAt: hour }, seven_day: { utilization: sevenDay, resetsAt: weekReset } } },
  at(start + minute * 60_000)) })
const search = (id: string) => [
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'mcp__exa__web_search_exa', input: { query: 'solidity transfer gas' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'URL: https://docs.example.org/x' }] }] } }),
]
const log = (stageId: string, waveId: string, task: string, lines: string[]): AuditAttemptLog => ({ stageId, waveId, taskId: task,
  attemptId: `r4-like/${task}`, attempt: 1, mode: 'captured', complete: true, truncated: false, stdout: lines.map(line => `${line}\n`).join('') })
const firstA = research.findIndex(task => task.pool === 'pool-a'), firstB = research.findIndex(task => task.pool === 'pool-b')
const lastA = research.findLastIndex(task => task.pool === 'pool-a'), lastB = research.findLastIndex(task => task.pool === 'pool-b')
const logsFor = (round5: boolean): AuditAttemptLog[] => research.map((task, index) => log('discovery', `wave-${task.wave}`, taskId(task), [
  ...(task.pool === 'pool-a' ? [...search(`${index}-1`), ...search(`${index}-2`)] : search(`${index}-1`)),
  ...(index === firstA ? [reading(5, 0.31, round5 ? 0.54 : 0.12)] : index === lastA ? [reading(9, 0.43, round5 ? 0.54 : 0.14)] : []),
  ...(index === firstB ? [reading(4, 0.05, 0.8)] : index === lastB ? [reading(8, 0.09, 0.03, week + 7 * 86_400)] : []),
]))

export function round4LikeInput(extra: Partial<AuditExportInput> = {}): AuditExportInput {
  return { auditId: 'r4-like', state: stateFor(false), snapshot, logs: logsFor(false), report: { markdown: report, artifactDigest: reportDigest },
    flagDomains: null, generatedAt: '2026-11-17T14:00:00.000Z', ...extra }
}

export function round5LikeInput(extra: Partial<AuditExportInput> = {}): AuditExportInput {
  return { ...round4LikeInput(), auditId: 'r5-like', state: stateFor(true), logs: logsFor(true), ...extra }
}
