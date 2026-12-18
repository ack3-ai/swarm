import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { ProviderUsage } from '../src/contracts.js'
import {
  ExportUsageError, FINDINGS_CSV_COLUMNS, benchmarkMarkdown, benchmarkSummary, collectAuditInput, findingsCsv, findingsJson, parseExportArgs,
  parseReportItems, partialWarning, severityBucket,
  type AuditExportInput, type AuditAttemptLog, type AuditSnapshot, type AuditState, finalReportMarkdown } from '../tools/audit-export-lib.js'
import { round4LikeInput, round5LikeInput } from './support/round4-like-audit.js'

const usage = (modelCalls: number, inputTokens: number, outputTokens: number, cachedInputTokens = 0): ProviderUsage => ({
  modelCalls, inputTokens, outputTokens, costUsd: 0, rawInputTokens: inputTokens + cachedInputTokens, cachedInputTokens,
  cacheAccountingComplete: true, costAccountingComplete: false,
})
const accepted = (stageId: string, waveId: string, taskId: string, model: string, protocol: object, used = usage(0, 0, 0)) => ({
  stageId, waveId, taskId, status: 'accepted' as const, model, protocol, usage: used, execution: { runId: 'audit-1' },
})
const admitted = (stageId: string, waveId: string, taskId: string, attempt: number, repair?: string) => ({
  type: 'agent.attempt-admitted', payload: { stageId, waveId, taskId, attempt,
    ...(repair === undefined ? {} : { formatRepairOrdinal: 1, formatRepairSourceDigest: repair }) },
})
const outputA = 'a'.repeat(64), outputB = 'b'.repeat(64), reportDigest = 'f'.repeat(64)
const decision = (observationId: string, action: string, finalDisposition: string, finalReference: string) =>
  ({ observationId, action, finalDisposition, finalReference, rationale: 'Reviewed against the source.' })
const link = (section: string, observationId: string, reference: string) => ({ observationId, reference, section })
const C1 = '## Report item C-1: Reentrancy in withdraw', C2 = '## Report item C-2', C3 = '## Report item C-3'

const report = [
  '# Audit report', '', 'Intro.', '',
  C1, '', 'Severity: High', '', 'Withdraw calls out before it updates the balance.', '', '### Proof', '', 'Severity: Low', 'Test passes.', '',
  '```text', '## Report item inside a code block', '```', '',
  C2, 'Owner check text first.', '  Severity:  Medium-ish  ', '',
  C3, '', 'An older item with no severity line.', '',
  '## Coverage and uncertainty', '', 'Severity: Low', 'OBS-2 was refuted.', '',
].join('\n')

const state: AuditState = {
  runId: 'audit-1', experimentId: 'bench', status: 'completed', terminalReason: null, releaseDigest: 'c'.repeat(64),
  artifacts: [
    accepted('discovery', 'wave-0', 'pool-p1-wave-0-research-1', 'model-a', { research: { role: 'state-lens', buildsOn: 'none',
      materialHighCriticalDelta: true, observations: [
        { id: 'OBS-1', statement: 'Withdraw, then "re-enter",\nbefore the balance update', conditions: [], consequence: 'Loss', evidence: ['src/V.sol:10'] },
        { id: 'OBS-2', statement: '=SUM(A1) fee rounding', conditions: [], consequence: 'Dust', evidence: ['src/V.sol:20'] },
      ] } }, usage(1, 1000, 200, 500)),
    accepted('discovery', 'wave-0', 'pool-p2-wave-0-research-1', 'model-b', { research: { role: 'math-lens', buildsOn: 'none',
      materialHighCriticalDelta: false, observations: [
        { id: 'OBS-3', statement: 'Reentrancy in withdraw', conditions: [], consequence: 'Loss', evidence: ['src/V.sol:11'] },
      ] } }, usage(2, 3000, 400)),
    { ...accepted('discovery', 'wave-1', 'pool-p2-wave-1-research-1', 'model-b', {}), status: 'additive-unavailable' as const,
      unavailableReason: 'discovery-boundary' as const },
    accepted('synthesis', 'synthesis', 'synthesizer', 'model-a', { synthesisDispositions: [
      { id: 'OBS-1', disposition: 'candidate', reference: 'C-1', rationale: 'Same withdraw path.' },
      { id: 'OBS-2', disposition: 'refuted', reference: 'none', rationale: 'Rounding favours the vault.' },
      { id: 'OBS-3', disposition: 'candidate', reference: 'C-1', rationale: 'Same withdraw path.' },
    ] }, usage(1, 100, 50)),
    accepted('coverage', 'independent-coverage', 'challenge', 'model-b', { challengeObservations: [
      { id: 'COV-1', disposition: 'candidate', reference: 'C-2', rationale: 'Owner check missing, anyone can sweep', perspective: 'architecture', referenceEvidence: null },
    ] }, usage(1, 200, 40)),
    accepted('coverage', 'coverage-union', 'coverage-union', 'deterministic', { coverageUnion: [{ observation:
      { id: 'COV-1', disposition: 'candidate', reference: 'C-2', rationale: 'Owner check missing, anyone can sweep', perspective: 'architecture', referenceEvidence: null },
      sourceTaskId: 'challenge', actorId: 'actor-2', model: 'model-b', provider: 'prov' }] }),
    accepted('negative-review', 'disposition-review', 'review-primary', 'model-a', { reviewDecisions: [
      decision('OBS-1', 'uphold', 'candidate', 'C-1'), decision('OBS-2', 'uphold', 'refuted', 'none'),
      decision('OBS-3', 'overturn', 'refuted', 'none'), decision('COV-1', 'narrow', 'candidate', 'C-2'),
      decision('OBS-9', 'unresolved', 'unresolved', 'U-1'),
    ] }, usage(1, 100, 50)),
    accepted('negative-review', 'review-union', 'review-union', 'deterministic', { reviewUnion: [{ observationId: 'OBS-1',
      decisions: [
        { ...decision('OBS-1', 'uphold', 'candidate', 'C-1'), reviewerTaskId: 'review-primary', actorId: 'actor-1', model: 'model-a', provider: 'openai' },
        { ...decision('OBS-1', 'narrow', 'candidate', 'C-1'), reviewerTaskId: 'review-replica', actorId: 'actor-3', model: 'model-b', provider: 'prov' },
      ], retainedReferences: ['C-1'], dissent: false }] }),
    accepted('verification', 'all-eligible-references', 'verifier', 'model-a', { verificationOutcomes: [
      { reference: 'C-1', observationIds: ['OBS-1'], behavior: 'reproduced', exploitability: 'supported', evidenceMethod: 'fresh-execution', evidence: 'Test passes.' },
      { reference: 'C-1', observationIds: ['OBS-3'], behavior: 'unresolved', exploitability: 'unresolved', evidenceMethod: 'source-inspection', evidence: 'Same path.' },
      { reference: 'C-2', observationIds: ['COV-1'], behavior: 'not-reproduced', exploitability: 'refuted', evidence: 'Owner is checked upstream.' },
      { reference: 'C-9', behavior: 'unresolved', exploitability: 'unresolved', evidence: 'Archived group outcome.' },
    ] }, usage(1, 100, 50)),
    { ...accepted('reporting', 'final-report', 'reporter', 'model-a', { retainedReferences: ['C-1', 'C-2'],
      reportSections: [link(C1, 'OBS-1', 'C-1'), link(C1, 'OBS-3', 'C-1'), link(C2, 'COV-1', 'C-2')] }, usage(1, 100, 50)),
    contentDigest: reportDigest, files: ['finding-draft.md'] },
    accepted('reporting', 'deterministic-final-seal', 'seal-final', 'deterministic', { finalCustody: {
      schemaVersion: 1, sourceReportArtifactDigest: reportDigest, negativeReviewUnionArtifactDigest: null,
      retainedReferences: ['C-1', 'C-2'], decisionDissentObservationIds: [], observations: [
        { observationId: 'OBS-1', observationDigest: '1'.repeat(64), primaryDispositionDigest: '2'.repeat(64),
          reportSections: [link(C1, 'OBS-1', 'C-1')], retainedReferences: ['C-1'], decisionDissent: false },
        { observationId: 'OBS-2', observationDigest: '3'.repeat(64), primaryDispositionDigest: '4'.repeat(64),
          reportSections: [], retainedReferences: [], decisionDissent: false },
        { observationId: 'OBS-3', observationDigest: '5'.repeat(64), primaryDispositionDigest: '6'.repeat(64),
          reportSections: [link(C1, 'OBS-3', 'C-1')], retainedReferences: [], decisionDissent: false },
        { observationId: 'COV-1', observationDigest: '7'.repeat(64), primaryDispositionDigest: '8'.repeat(64),
          reportSections: [link(C2, 'COV-1', 'C-2')], retainedReferences: ['C-2'], decisionDissent: false },
      ] } }),
  ],
  rejectedAttempts: [
    { stageId: 'discovery', waveId: 'wave-0', taskId: 'pool-p1-wave-0-research-1', attempt: 1, outputDigest: outputA,
      diagnostics: ['submission.observations[0].researchQueries: missing native search evidence'], usage: usage(1, 100, 10) },
    { stageId: 'discovery', waveId: 'wave-0', taskId: 'pool-p2-wave-0-research-1', attempt: 1, outputDigest: null,
      diagnostics: ['native transport failed'], providerBackoff: { signature: 'dsh:TRANSPORT' }, usage: usage(0, 0, 0) },
    { stageId: 'synthesis', waveId: 'synthesis', taskId: 'synthesizer', attempt: 1, outputDigest: outputB,
      diagnostics: ['submission.dispositions[0].rationale must be a non-empty string'], usage: usage(1, 100, 10) },
  ],
  journal: [
    admitted('discovery', 'wave-0', 'pool-p1-wave-0-research-1', 1),
    admitted('discovery', 'wave-0', 'pool-p1-wave-0-research-1', 2, outputA),
    admitted('discovery', 'wave-0', 'pool-p2-wave-0-research-1', 1),
    admitted('discovery', 'wave-0', 'pool-p2-wave-0-research-1', 2),
    admitted('synthesis', 'synthesis', 'synthesizer', 1),
    admitted('synthesis', 'synthesis', 'synthesizer', 2, outputB),
    admitted('negative-review', 'disposition-review', 'review-replica', 1),
    { type: 'task.failed', payload: { taskId: 'review-replica', error: 'output correction allowance is exhausted',
      category: 'agent-repair-exhausted', retryable: false } },
  ],
}

const view = (taskId: string, agentId: string, modelPool: string | undefined, promptKind: string, role: string, model: string) =>
  ({ taskId, agentId, ...(modelPool === undefined ? {} : { modelPool }), promptKind, role, model, provider: modelPool === 'p2' ? 'prov' : 'openai' })
const timing = (startedAt: string | null, finishedAt: string | null) => ({ startedAt, finishedAt,
  elapsedMs: startedAt && finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : null })

const snapshot: AuditSnapshot = {
  timing: timing('2026-11-10T10:00:00.000Z', '2026-11-10T14:00:00.000Z'),
  stages: [
    { id: 'discovery', kind: 'discovery', timing: timing('2026-11-10T10:01:00.000Z', '2026-11-10T12:00:00.000Z') },
    { id: 'synthesis', kind: 'synthesis', timing: timing('2026-11-10T12:00:00.000Z', '2026-11-10T12:30:00.000Z') },
    { id: 'coverage', kind: 'coverage', timing: timing('2026-11-10T12:30:00.000Z', '2026-11-10T13:00:00.000Z') },
    { id: 'negative-review', kind: 'negative-review', timing: timing('2026-11-10T13:00:00.000Z', '2026-11-10T13:20:00.000Z') },
    { id: 'verification', kind: 'verification', timing: timing('2026-11-10T13:20:00.000Z', '2026-11-10T13:40:00.000Z') },
    { id: 'reporting', kind: 'reporting', timing: timing('2026-11-10T13:40:00.000Z', null) },
  ],
  waves: [
    { id: 'wave-0@p1', sourceWaveId: 'wave-0', stageId: 'discovery', status: 'complete', tasks: [
      view('pool-p1-wave-0-research-1', 'pool-p1-research-1', 'p1', 'research', 'state-lens', 'model-a')] },
    { id: 'wave-0@p2', sourceWaveId: 'wave-0', stageId: 'discovery', status: 'complete', tasks: [
      view('pool-p2-wave-0-research-1', 'pool-p2-research-1', 'p2', 'research', 'math-lens', 'model-b')] },
    { id: 'wave-1@p1', sourceWaveId: 'wave-1', stageId: 'discovery', status: 'not-run', tasks: [
      view('pool-p1-wave-1-research-1', 'pool-p1-research-1', 'p1', 'research', 'state-lens', 'model-a')] },
    { id: 'wave-1@p2', sourceWaveId: 'wave-1', stageId: 'discovery', status: 'complete', tasks: [
      view('pool-p2-wave-1-research-1', 'pool-p2-research-1', 'p2', 'research', 'math-lens', 'model-b')] },
    { id: 'synthesis', stageId: 'synthesis', status: 'complete', tasks: [view('synthesizer', 'synthesizer', 'p1', 'synthesis', 'synthesizer', 'model-a')] },
    { id: 'independent-coverage', stageId: 'coverage', status: 'complete', tasks: [view('challenge', 'challenge', 'p2', 'coverage-challenge', 'challenger', 'model-b')] },
    { id: 'coverage-union', stageId: 'coverage', status: 'complete', tasks: [view('coverage-union', 'coverage-union', undefined, 'coverage-union', 'union', 'deterministic')] },
    { id: 'disposition-review', stageId: 'negative-review', status: 'complete', tasks: [
      view('review-primary', 'review-primary', 'p1', 'negative-review', 'reviewer', 'model-a'),
      view('review-replica', 'review-replica', 'p2', 'negative-review', 'reviewer', 'model-b')] },
    { id: 'review-union', stageId: 'negative-review', status: 'complete', tasks: [view('review-union', 'review-union', undefined, 'review-union', 'union', 'deterministic')] },
    { id: 'all-eligible-references', stageId: 'verification', status: 'complete', tasks: [view('verifier', 'verifier', 'p1', 'verification', 'verifier', 'model-a')] },
    { id: 'final-report', stageId: 'reporting', status: 'complete', tasks: [view('reporter', 'reporter', 'p1', 'reporting', 'reporter', 'model-a')] },
  ],
  control: { blockedTasks: [{ taskId: 'review-replica', category: 'agent-repair-exhausted', message: 'output correction allowance is exhausted' }] },
  configuration: {
    promptDigest: 'd'.repeat(64), poolPrompts: [{ pool: 'p2', digest: 'e'.repeat(64) }],
    pools: [
      { id: 'p1', backend: 'codex', model: 'model-a', agents: 1 },
      { id: 'p2', backend: 'dsh-chat-completions', provider: 'prov', model: 'model-b', agents: 1 },
    ],
  },
}

const jsonl = (...events: object[]) => events.map(event => `${JSON.stringify(event)}\n`).join('')
const limits = (observedAt: string, windows: [string, number, string][]) => ({ type: 'subscription_limits', limits: {
  provider: 'codex', observedAt, exhausted: false,
  windows: windows.map(([name, usedPercent, resetsAt]) => ({ name, usedPercent, resetsAt })) } })
const exa = (id: string, query: string, completed: object) => [
  { type: 'item.started', item: { id, type: 'mcp_tool_call', server: 'exa', tool: 'web_search_exa', arguments: { query }, status: 'in_progress' } },
  { type: 'item.completed', item: { id, type: 'mcp_tool_call', server: 'exa', tool: 'web_search_exa', arguments: { query }, ...completed } },
]
const command = (id: string, text: string) => ({ type: 'item.completed', item: { id, type: 'command_execution', command: text,
  aggregated_output: '', exit_code: 0, status: 'completed' } })
const log = (taskId: string, stageId: string, waveId: string, attempt: number, stdout: string,
  mode: AuditAttemptLog['mode'] = 'captured'): AuditAttemptLog => ({ stageId, waveId, taskId,
  attemptId: `audit-1/${String(attempt).repeat(64)}`, attempt, mode, complete: true, truncated: false, stdout })

const logs: AuditAttemptLog[] = [
  log('pool-p1-wave-0-research-1', 'discovery', 'wave-0', 1, jsonl(
    { type: 'thread.started', thread_id: 'thread-1' },
    ...exa('s1', 'vault reentrancy', { status: 'completed', result: { content: [{ type: 'text',
      text: 'Title: A\nURL: https://blog.example.org/post-1\nTitle: B\nURL: https://other.net/a' }] } }),
    ...exa('s2', 'second query', { status: 'failed', error: { message: 'upstream' } }),
    command('c1', 'curl -s https://api.example.org/v1/x && git clone git@example.org:org/repo.git'),
    command('c2', 'echo notexample.org'),
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    limits('2026-11-10T10:05:00.000Z', [['300-minutes', 10, '2026-11-10T14:00:00.000Z'], ['10080-minutes', 40, '2026-11-12T00:00:00.000Z']]),
  )),
  log('pool-p1-wave-0-research-1', 'discovery', 'wave-0', 2, jsonl(
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    limits('2026-11-10T11:00:00.000Z', [['300-minutes', 25.5, '2026-11-10T14:00:00.000Z'], ['10080-minutes', 5, '2026-11-19T00:00:00.000Z']]),
  )),
  log('pool-p2-wave-0-research-1', 'discovery', 'wave-0', 2, jsonl(
    { type: 'tool_call', tool: 'mcp__exa__web_search_exa', callId: 'k1', input: { query: 'erc4626 rounding' } },
    { type: 'tool_result', callId: 'k1', status: 'completed', result: 'URL: https://sub.example.org/page\nURL: https://example.com/x' },
    { type: 'tool_call', tool: 'mcp__exa__web_fetch_exa', callId: 'k2', input: { urls: ['https://docs.example.org/guide'] } },
    { type: 'tool_result', callId: 'k2', status: 'completed', result: 'Guide text' },
    { type: 'tool_call', tool: 'mcp__exa__web_search_exa', callId: 'k3', input: { query: 'second' } },
    { type: 'tool_result', callId: 'k3', status: 'failed', result: 'Error: quota' },
    { type: 'tool_call', tool: 'bash', callId: 'k4', input: { command: 'wget http://mirror.example.org/file' } },
  )),
  log('synthesizer', 'synthesis', 'synthesis', 1, '', 'stderr-tail-only'),
]

const input = (extra: Partial<AuditExportInput> = {}): AuditExportInput => ({ auditId: 'audit-1', state, snapshot, logs,
  report: { markdown: report, artifactDigest: reportDigest }, flagDomains: null, generatedAt: '2026-11-17T00:00:00.000Z', ...extra })

/** RFC 4180 reader for the round trip; the exports must stay readable by any spreadsheet. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = [], field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (char === '"') quoted = false
      else field += char
    } else if (char === '"') quoted = true
    else if (char === ',') { row.push(field); field = '' }
    else if (char === '\r' && text[i + 1] === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++ }
    else field += char
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows
}
const csvRecords = (text: string) => {
  const [header, ...rows] = parseCsv(text)
  expect(rows.every(row => row.length === header!.length)).toBe(true)
  return rows.map(row => Object.fromEntries(header!.map((name, index) => [name, row[index]])))
}

describe('report items', () => {
  it('reads each "## Report item" section and its first Severity line exactly as written', () => {
    const items = parseReportItems(report)
    expect(items.map(item => [item.heading, item.severity])).toEqual([[C1, 'High'], [C2, 'Medium-ish'], [C3, 'missing']])
    // The section runs to the next heading of the same or a higher level; sub-headings and code stay in it.
    expect(items[0]!.section).toContain('### Proof')
    expect(items[0]!.section).toContain('## Report item inside a code block')
    expect(items[0]!.section.startsWith(C1)).toBe(true)
    expect(items[0]!.section).not.toContain(C2)
    // Reports written before the severity line existed still parse; every item is "missing".
    expect(parseReportItems('## Report item C-1\n\nText.\n').map(item => item.severity)).toEqual(['missing'])
    expect(parseReportItems('# Report\n\nNo items.\n')).toEqual([])
  })
})

describe('severity buckets', () => {
  it('match the first word case-insensitively, accept Info, and send anything else to missing', () => {
    expect(['High', 'high.', '**Critical**', 'Info', 'informational, minor', 'LOW (dust)', 'Medium-ish', 'Severe', 'missing']
      .map(severityBucket)).toEqual(['High', 'High', 'Critical', 'Informational', 'Informational', 'Low', 'missing', 'missing', 'missing'])
  })
})

const counts = (values: Partial<Record<'Critical' | 'High' | 'Medium' | 'Low' | 'Warning' | 'Informational' | 'missing' | 'total', number>> = {}) =>
  ({ Critical: 0, High: 0, Medium: 0, Low: 0, Warning: 0, Informational: 0, missing: 0, total: 0, ...values })

describe('findings export', () => {
  it('writes one CSV row per report item with its references, severity, verification, finders and scoring columns', () => {
    const text = findingsCsv(input())
    expect(parseCsv(text)[0]).toEqual([...FINDINGS_CSV_COLUMNS])
    expect(FINDINGS_CSV_COLUMNS.slice(-2)).toEqual(['answerKeyId', 'scorerNote'])
    const rows = csvRecords(text)
    expect(rows).toEqual([
      { heading: C1, references: 'C-1', title: 'Withdraw, then "re-enter",\nbefore the balance update', severity: 'High',
        verification: 'C-1/OBS-1: reproduced/supported; C-1/OBS-3: unresolved/unresolved',
        foundByFamilies: 'codex:model-a; dsh-chat-completions:model-b', foundByPools: 'p1; p2', uniqueFamily: 'no', uniquePool: 'no',
        firstTask: 'pool-p1-wave-0-research-1', firstPool: 'p1', firstLane: 'pool-p1-research-1', firstWave: 'wave-0', firstLens: '',
        answerKeyId: '', scorerNote: '' },
      { heading: C2, references: 'C-2', title: 'Owner check missing, anyone can sweep', severity: 'Medium-ish',
        verification: 'C-2/COV-1: not-reproduced/refuted', foundByFamilies: 'dsh-chat-completions:model-b', foundByPools: 'p2', uniqueFamily: 'yes', uniquePool: 'yes',
        firstTask: 'challenge', firstPool: 'p2', firstLane: 'challenge', firstWave: 'independent-coverage', firstLens: '',
        answerKeyId: '', scorerNote: '' },
      // Not linked by the reporter (as in reports written before report sections): no references or finders.
      { heading: C3, references: '', title: 'Report item C-3', severity: 'missing', verification: '',
        foundByFamilies: '', foundByPools: '', uniqueFamily: 'no', uniquePool: 'no', firstTask: '', firstPool: '', firstLane: '', firstWave: '', firstLens: '',
        answerKeyId: '', scorerNote: '' },
    ])
    expect(text).toContain('"Withdraw, then ""re-enter"",\nbefore the balance update"')
  })

  it('writes a final report draft without refuted items, most severe first', () => {
    const json = findingsJson(input())
    const text = finalReportMarkdown(input())
    expect(text).toContain('| # | Item | Severity | Verified |')
    // Every kept item's section appears once; a refuted one only in "Left out".
    for (const item of json.reportItems) {
      const refuted = item.verification.length > 0 && item.verification.every(outcome => outcome.exploitability === 'refuted' || outcome.behavior === 'not-reproduced')
      if (refuted) expect(text).toContain(`- ${item.title}: refuted by verification`)
      else expect(text).toContain(item.section)
    }
    const lines = text.split('\n'), start = lines.indexOf('|---|---|---|---|') + 1
    const rows = lines.slice(start, lines.indexOf('', start)).map(line => line.split(' | ').at(-2)!.trim())
    expect(rows.length).toBeGreaterThan(0)
    const order = ['Critical', 'High', 'Medium', 'Low', 'Warning', 'Informational', 'missing']
    expect(rows.map(value => order.indexOf(value))).toEqual(rows.map(value => order.indexOf(value)).toSorted((a, b) => a - b))
  })

  it('keeps each report section and every observation with its path through the stages', () => {
    const json = findingsJson(input())
    expect(json.reportItems.map(item => [item.heading, item.uniqueFamily, item.uniquePool])).toEqual([[C1, false, false], [C2, true, true], [C3, false, false]])
    expect(json.reportItems[0]!.section).toContain('Withdraw calls out before it updates the balance.')
    expect(json.reportItems[0]!.pairs).toEqual([{ reference: 'C-1', observationId: 'OBS-1' }, { reference: 'C-1', observationId: 'OBS-3' }])
    const byId = Object.fromEntries(json.observations.map(observation => [observation.id, observation]))
    expect(Object.keys(byId)).toEqual(['OBS-1', 'OBS-2', 'OBS-3', 'COV-1', 'OBS-9'])
    expect(byId['OBS-1']).toMatchObject({ furthestStage: 'report', disposition: 'candidate', synthesisReference: 'C-1',
      itemsInReference: 2, reportSections: [C1], firstTask: { taskId: 'pool-p1-wave-0-research-1', stageId: 'discovery',
        waveId: 'wave-0', pool: 'p1', family: 'codex:model-a', lane: 'pool-p1-research-1', role: 'state-lens', model: 'model-a' },
      reviewDecisions: [{ reviewer: 'review-primary', action: 'uphold', finalDisposition: 'candidate', finalReference: 'C-1' },
        { reviewer: 'review-replica', action: 'narrow', finalDisposition: 'candidate', finalReference: 'C-1' }],
      verificationOutcomes: [{ reference: 'C-1', behavior: 'reproduced', exploitability: 'supported', evidenceMethod: 'fresh-execution' }] })
    // Dropped before the report: refuted at synthesis and the refutation upheld.
    expect(byId['OBS-2']).toMatchObject({ furthestStage: 'discovery', disposition: 'refuted', synthesisReference: 'none', itemsInReference: null })
    // Kept by synthesis in C-1 with OBS-1 (a duplicate), then overturned by review.
    expect(byId['OBS-3']).toMatchObject({ furthestStage: 'verification', synthesisReference: 'C-1', itemsInReference: 2 })
    expect(byId['COV-1']).toMatchObject({ furthestStage: 'report', firstTask: { stageId: 'coverage', lane: 'challenge' } })
    // Seen only in a review decision: its source is not in this run's records.
    expect(byId['OBS-9']).toMatchObject({ furthestStage: 'negative-review', firstTask: null })
    // A verified reference with no "## Report item": listed with the heading that discusses it (none here).
    expect(json.discussedNotReported).toEqual([{ reference: 'C-9', headings: [],
      outcomes: [{ reference: 'C-9', observationId: null, behavior: 'unresolved', exploitability: 'unresolved' }] }])
  })
})

describe('benchmark export', () => {
  it('keeps the header, tokens and cost per family and pool, stage times, searches and failed tasks', () => {
    const summary = benchmarkSummary(input())
    expect(summary.header).toMatchObject({ auditId: 'audit-1', releaseDigest: 'c'.repeat(64),
      prompts: { main: 'd'.repeat(64), pools: [{ pool: 'p2', digest: 'e'.repeat(64) }] },
      startedAt: '2026-11-10T10:00:00.000Z', endedAt: '2026-11-10T14:00:00.000Z', wallTimeMs: 14_400_000,
      modelCalls: 10, apiCostUsd: null, lenses: [], pools: [
        { id: 'p1', family: 'codex:model-a', agents: 1, lanes: [{ lane: 'pool-p1-research-1', roles: ['state-lens'] }],
          discoveryWaves: { configured: 2, completed: 1 } },
        { id: 'p2', family: 'dsh-chat-completions:model-b', agents: 1, lanes: [{ lane: 'pool-p2-research-1', roles: ['math-lens'] }],
          discoveryWaves: { configured: 2, completed: 2 } },
      ] })
    const codex = { pools: ['p1'], tasks: 5, billing: 'subscription', costUsd: null,
      tokens: { modelCalls: 7, inputTokens: 1600, outputTokens: 420, cachedInputTokens: 500, cacheAccountingComplete: true } }
    const dsh = { pools: ['p2'], tasks: 4, billing: 'api', costUsd: null, costNote: 'no costRates in the pool connection, so the engine recorded no cost',
      tokens: { modelCalls: 3, inputTokens: 3200, outputTokens: 440, cachedInputTokens: 0 } }
    expect(summary.families).toMatchObject([{ family: 'codex:model-a', backend: 'codex', model: 'model-a', ...codex },
      { family: 'dsh-chat-completions:model-b', ...dsh }])
    expect(summary.pools).toMatchObject([{ pool: 'p1', family: 'codex:model-a', tasks: 5, billing: 'subscription', costUsd: null, tokens: codex.tokens },
      { pool: 'p2', family: 'dsh-chat-completions:model-b', tasks: 4, billing: 'api', costUsd: null, costNote: dsh.costNote, tokens: dsh.tokens }])
    expect(summary.header.apiCostNote).toBe('unknown for pool p2: no costRates in the pool connection, so the engine recorded no cost')
    expect(summary.stages[0]).toEqual({ id: 'discovery', kind: 'discovery', startedAt: '2026-11-10T10:01:00.000Z',
      endedAt: '2026-11-10T12:00:00.000Z', wallTimeMs: 7_140_000 })
    expect(summary.stages.at(-1)).toMatchObject({ id: 'reporting', endedAt: null, wallTimeMs: null })
    expect(summary.searches.byPool).toEqual([
      { pool: 'p1', succeeded: 1, failed: 1, unfinished: 0, attemptsRead: 2, attemptsWithoutLog: 1 },
      { pool: 'p2', succeeded: 1, failed: 1, unfinished: 0, attemptsRead: 1, attemptsWithoutLog: 0 },
    ])
    expect(summary.searches.byStage).toEqual([
      { stage: 'discovery', succeeded: 2, failed: 2, unfinished: 0, attemptsRead: 3, attemptsWithoutLog: 0 },
      { stage: 'synthesis', succeeded: 0, failed: 0, unfinished: 0, attemptsRead: 0, attemptsWithoutLog: 1 },
    ])
    expect(summary.reliability.byPool).toEqual([
      { pool: 'p1', correctionTurns: { 'output-validation': 1, 'search-citations': 1 }, retries: {}, retriedTasks: [],
        failed: [], blocked: [], unavailable: [] },
      { pool: 'p2', correctionTurns: {}, retries: { 'provider-backoff:dsh:TRANSPORT': 1 }, retriedTasks: ['pool-p2-wave-0-research-1'],
        failed: [{ taskId: 'review-replica', category: 'agent-repair-exhausted', retryable: false, error: 'output correction allowance is exhausted' }],
        blocked: [{ taskId: 'review-replica', category: 'agent-repair-exhausted', message: 'output correction allowance is exhausted' }],
        unavailable: [{ taskId: 'pool-p2-wave-1-research-1', reason: 'discovery-boundary' }] },
    ])
    expect(summary.domainFlags).toBeNull()
    expect(summary.notVisible.join('\n')).toMatch(/Codex built-in web search/)
    expect(summary).not.toHaveProperty('observations')
  })

  it('counts report items by severity, unverified items and refutations, each once', () => {
    const { report } = benchmarkSummary(input())
    expect(report).toEqual({
      found: counts({ High: 1, missing: 2, total: 3 }),
      unverified: 2,
      unverifiedItems: [{ heading: C2, severity: 'Medium-ish', reason: 'refuted' }, { heading: C3, severity: 'missing', reason: 'no-outcome' }],
      // OBS-2 refuted at synthesis; OBS-3 kept by synthesis and dropped by review; C-2's exploit refuted in verification.
      refuted: { atSynthesis: 1, afterReview: 1, inVerification: 1, total: 3 },
      refutedReferences: [{ reference: 'C-2', headings: [C2] }],
      unrecognizedSeverities: [{ heading: C2, severity: 'Medium-ish' }],
    })
  })

  it('credits a report item to every family, pool and lane with an observation merged into it; unique within each table', () => {
    const summary = benchmarkSummary(input())
    expect(summary.families.map(family => [family.family, family.observationsRaised, family.found, family.unique, family.refuted])).toEqual([
      ['codex:model-a', 2, counts({ High: 1, total: 1 }), counts(), { count: 1, raised: 2 }],
      ['dsh-chat-completions:model-b', 2, counts({ High: 1, missing: 1, total: 2 }), counts({ missing: 1, total: 1 }), { count: 2, raised: 2 }],
    ])
    expect(summary.pools.map(pool => [pool.pool, pool.unique?.total])).toEqual([['p1', 0], ['p2', 1]])
    expect(summary.lanes).toEqual([
      { lane: 'pool-p1-research-1', pool: 'p1', observationsRaised: 2, found: counts({ High: 1, total: 1 }), unique: counts() },
      { lane: 'pool-p2-research-1', pool: 'p2', observationsRaised: 1, found: counts({ High: 1, total: 1 }), unique: counts() },
      { lane: 'challenge', pool: 'p2', observationsRaised: 1, found: counts({ missing: 1, total: 1 }), unique: counts({ missing: 1, total: 1 }) },
    ])
  })

  it('prints a scoreboard with a Missing column only when some severity is missing, and no pool or lens tables when not needed', () => {
    const markdown = benchmarkMarkdown(benchmarkSummary(input()))
    expect(markdown).toContain('| Critical | High | Medium | Low | Info | Missing | Total | Unverified | Refuted |')
    expect(markdown).toContain('| 0 | 1 | 0 | 0 | 0 | 2 | 3 | 2 | 3 |')
    expect(markdown).toContain('Audit audit-1 · completed · wall time 4 h 0 min · API cost unknown · 10 model calls')
    expect(markdown).toContain('| codex:model-a | 0 (0) | 1 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 1 (0) | 1 of 2 | subscription | 7-day not comparable (window reset), 5-hour +15.5% |')
    expect(markdown).toContain('| dsh-chat-completions:model-b | 0 (0) | 1 (0) | 0 (0) | 0 (0) | 0 (0) | 1 (1) | 2 (1) | 2 of 2 | unknown | — |')
    expect(markdown).not.toContain('## Per pool')
    expect(markdown).not.toContain('## Per lens')
    expect(markdown).toContain('Other: searches 2 succeeded, 2 failed · correction turns 2 · failed tasks 1 · flagged-domain hits: not checked')
  })

  it('shows the recorded cost of API-key pools, unknown without rates or with incomplete accounting, and no USD for subscriptions', () => {
    const rates = { uncachedInputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 2 }
    const priced = (complete: boolean): AuditExportInput => input({
      snapshot: { ...snapshot, configuration: { ...snapshot.configuration, pools: snapshot.configuration!.pools!.map(pool =>
        pool.id === 'p2' ? { ...pool, connection: { costRates: rates } } : pool) } },
      state: { ...state, artifacts: state.artifacts.map(artifact => artifact.model !== 'model-b' || artifact.usage.modelCalls === 0 ? artifact
        : { ...artifact, usage: { ...artifact.usage, costUsd: artifact.taskId === 'challenge' ? 0.0008 : 0.012, costAccountingComplete: complete } }) } })
    const summary = benchmarkSummary(priced(true))
    expect(summary.header.apiCostUsd).toBeCloseTo(0.0128, 12)
    expect(summary.families[1]).toMatchObject({ billing: 'api' })
    expect(summary.families[1]!.costUsd).toBeCloseTo(0.0128, 12)
    expect(summary.pools[1]!.costUsd).toBeCloseTo(0.0128, 12)
    expect(summary.families[0]).toMatchObject({ billing: 'subscription', costUsd: null })
    expect(benchmarkMarkdown(summary)).toContain('· API cost $0.01 ·')
    const incomplete = benchmarkSummary(priced(false))
    expect(incomplete.pools[1]).toMatchObject({ costUsd: null, costNote: 'cost accounting incomplete: some calls were not priced' })
    expect(incomplete.header).toMatchObject({ apiCostUsd: null, apiCostNote: 'unknown for pool p2: cost accounting incomplete: some calls were not priced' })
    // Without any API-key pool there is no cost at all.
    const subscriptionOnly = benchmarkSummary(round4LikeInput())
    expect(subscriptionOnly.header).not.toHaveProperty('apiCostUsd')
    expect(benchmarkMarkdown(subscriptionOnly)).not.toMatch(/\$|cost \$|API cost/)
  })

  it('reports first and last subscription use per window, per family and per pool, and refuses a difference across a reset', () => {
    const summary = benchmarkSummary(input())
    const windows = [
      { provider: 'codex', window: '10080-minutes',
        first: { observedAt: '2026-11-10T10:05:00.000Z', usedPercent: 40, resetsAt: '2026-11-12T00:00:00.000Z' },
        last: { observedAt: '2026-11-10T11:00:00.000Z', usedPercent: 5, resetsAt: '2026-11-19T00:00:00.000Z' },
        usedPercentDifference: null, comparable: false, reason: 'window reset between the observations' },
      { provider: 'codex', window: '300-minutes',
        first: { observedAt: '2026-11-10T10:05:00.000Z', usedPercent: 10, resetsAt: '2026-11-10T14:00:00.000Z' },
        last: { observedAt: '2026-11-10T11:00:00.000Z', usedPercent: 25.5, resetsAt: '2026-11-10T14:00:00.000Z' },
        usedPercentDifference: 15.5, comparable: true },
    ]
    expect(summary.families[0]!.subscription).toEqual(windows.map(window => ({ pool: 'p1', ...window })))
    expect(summary.pools[0]!.subscription).toEqual(windows)
    expect(summary.families[1]!.subscription).toEqual([])
  })

  it('lists every search result, fetch and command that names a flagged domain or a subdomain', () => {
    const summary = benchmarkSummary(input({ flagDomains: ['example.org'] }))
    const hit = (taskId: string, attempt: number, pool: string, kind: string, url: string) =>
      ({ taskId, stageId: 'discovery', waveId: 'wave-0', attempt, pool, kind, url, domain: 'example.org' })
    expect(summary.domainFlags!.hits).toEqual([
      hit('pool-p1-wave-0-research-1', 1, 'p1', 'search-result', 'https://blog.example.org/post-1'),
      hit('pool-p1-wave-0-research-1', 1, 'p1', 'command', 'https://api.example.org/v1/x'),
      hit('pool-p1-wave-0-research-1', 1, 'p1', 'command', 'example.org'),
      hit('pool-p2-wave-0-research-1', 2, 'p2', 'search-result', 'https://sub.example.org/page'),
      hit('pool-p2-wave-0-research-1', 2, 'p2', 'fetch', 'https://docs.example.org/guide'),
      hit('pool-p2-wave-0-research-1', 2, 'p2', 'command', 'http://mirror.example.org/file'),
    ])
    expect(summary.domainFlags!.attemptsWithoutLog).toEqual([{ taskId: 'synthesizer', stageId: 'synthesis', waveId: 'synthesis', attempt: 1, mode: 'stderr-tail-only' }])
    expect(benchmarkMarkdown(summary)).toContain('flagged-domain hits 6')
  })
})

describe('round-4-like audit', () => {
  const input4 = round4LikeInput()
  const summary = benchmarkSummary(input4)
  const severities = counts({ High: 1, Medium: 1, Low: 1, total: 3 })

  it('counts refutations once each, including C-3 refuted in verification under "Coverage and uncertainty"', () => {
    expect(summary.report).toMatchObject({ found: severities, unverified: 0,
      refuted: { atSynthesis: 11, afterReview: 0, inVerification: 1, total: 12 },
      refutedReferences: [{ reference: 'C-3', headings: ['## Coverage and uncertainty'] }] })
    expect(findingsJson(input4).discussedNotReported).toMatchObject([{ reference: 'C-3', headings: ['## Coverage and uncertainty'],
      outcomes: [{ observationId: 'OBS-POOL-B-W0-R1-3', behavior: 'reproduced', exploitability: 'refuted' },
        { observationId: 'OBS-POOL-B-W0-R2-2', behavior: 'reproduced', exploitability: 'refuted' }] }])
  })

  it('counts found and unique per family, per pool and per lens', () => {
    expect(summary.families).toMatchObject([{ family: 'claude:model-c', pools: ['pool-a', 'pool-b'], observationsRaised: 28,
      found: severities, unique: severities, refuted: { count: 13, raised: 28 } }])
    // C-1 and C-2 were found by both pools; only C-4 (Low) is unique, to pool-a.
    expect(summary.pools.map(pool => [pool.pool, pool.found, pool.unique, pool.refuted])).toEqual([
      ['pool-a', severities, counts({ Low: 1, total: 1 }), { count: 8, raised: 16 }],
      ['pool-b', counts({ High: 1, Medium: 1, total: 2 }), counts(), { count: 5, raised: 12 }],
    ])
    expect(summary.lenses.map(lens => [lens.lens, lens.observationsRaised, lens.found?.total, lens.unique?.total])).toEqual([
      ['trust-boundaries', 6, 2, 0], ['state-order', 4, 2, 0], ['edge-values', 4, 1, 1], ['none', 14, 2, 0]])
    expect(csvRecords(findingsCsv(input4)).map(row => [row.foundByPools, row.uniqueFamily, row.uniquePool, row.firstLens]))
      .toEqual([['pool-b; pool-a', 'yes', 'no', ''], ['pool-b; pool-a', 'yes', 'no', ''], ['pool-a', 'yes', 'yes', 'edge-values']])
  })

  it('shows subscription pools without USD, and Claude subscription use from the real event shape', () => {
    expect(summary.header).toMatchObject({ modelCalls: 14, wallTimeMs: 965_129 })
    expect(summary.families[0]).toMatchObject({ billing: 'subscription', costUsd: null, tokens: { modelCalls: 14, inputTokens: 267_682,
      outputTokens: 74_180, cachedInputTokens: 1_628_035 } })
    expect(summary.pools.map(pool => [pool.billing, pool.costUsd, pool.tokens.modelCalls])).toEqual([['subscription', null, 10], ['subscription', null, 4]])
    expect(summary.pools[0]!.subscription.map(window => [window.window, window.usedPercentDifference])).toEqual([['five_hour', 12], ['seven_day', 2]])
    expect(summary.pools[1]!.subscription.map(window => [window.window, window.usedPercentDifference, window.comparable]))
      .toEqual([['five_hour', 4], ['seven_day', null]].map(([window, difference]) => [window, difference, difference !== null]))
  })

  it('prints the scoreboard', () => {
    const markdown = benchmarkMarkdown(summary)
    for (const line of [
      '# Benchmark r4-like',
      'Audit r4-like · completed · wall time 16 min 5 s · 14 model calls',
      '| Critical | High | Medium | Low | Info | Total | Unverified | Refuted |',
      '| 0 | 1 | 1 | 1 | 0 | 3 | 0 | 12 |',
      'Refuted: 11 at synthesis, 0 after negative review, 1 in verification.',
      '| claude:model-c | 0 (0) | 1 (1) | 1 (1) | 1 (1) | 0 (0) | 3 (3) | 13 of 28 | subscription | pool-a: 5-hour +12%, 7-day +2%; pool-b: 5-hour +4%, 7-day not comparable (window reset) |',
      '## Per pool: found (unique among pools)',
      '| pool-a | 0 (0) | 1 (0) | 1 (0) | 1 (1) | 0 (0) | 3 (1) | 8 of 16 | subscription | 5-hour +12%, 7-day +2% |',
      '| pool-b | 0 (0) | 1 (0) | 1 (0) | 0 (0) | 0 (0) | 2 (0) | 5 of 12 | subscription | 5-hour +4%, 7-day not comparable (window reset) |',
      '## Per lens: found (unique among lenses)',
      '| edge-values | 0 (0) | 0 (0) | 0 (0) | 1 (1) | 0 (0) | 1 (1) |',
      '| none | 0 (0) | 1 (0) | 1 (0) | 0 (0) | 0 (0) | 2 (0) |',
      'Stages: preflight 30.1 s · recon 1 min 6 s · discovery 7 min 13 s · synthesis 1 min 20 s · coverage 1 min 6 s · negative-review 1 min 37 s · verification 1 min 35 s · reporting 1 min 23 s',
      'Other: searches 12 succeeded, 0 failed · correction turns 0 · failed tasks 0 · flagged-domain hits: not checked',
    ]) expect(markdown.split('\n')).toContain(line)
    expect(markdown).toMatch(/^Notes: .*limitations/m)
  })
})

describe('round-5-like audit', () => {
  // Synthesis refuted OBS-POOL-A-W1-R1-2 (edge-values lens); negative review overturned it into C-1.
  const summary = benchmarkSummary(round5LikeInput())

  it('uses the final decision after negative review: a restored observation is found, not refuted at synthesis', () => {
    expect(summary.report.refuted).toEqual({ atSynthesis: 10, afterReview: 0, inVerification: 1, total: 11 })
    expect(summary.pools.map(pool => [pool.pool, pool.refuted])).toEqual([['pool-a', { count: 7, raised: 16 }], ['pool-b', { count: 5, raised: 12 }]])
    expect(summary.families[0]!.refuted).toEqual({ count: 12, raised: 28 })
    // edge-values now also found C-1 (High), shared with other lenses; C-4 (Low) stays unique to it.
    expect(summary.lenses.find(lens => lens.lens === 'edge-values')).toMatchObject({
      found: counts({ High: 1, Low: 1, total: 2 }), unique: counts({ Low: 1, total: 1 }) })
    expect(summary.lanes.find(lane => lane.lane === 'pool-a-research-1')?.found).toEqual(counts({ High: 1, Medium: 1, Low: 1, total: 3 }))
    const restored = findingsJson(round5LikeInput()).reportItems[0]!
    expect(restored.foundBy.lenses).toContain('edge-values')
  })

  it('gives each observation its standing after negative review in the findings JSON', () => {
    const observations = findingsJson(round5LikeInput()).observations
    const of = (id: string) => observations.find(item => item.id === id)
    // Synthesis refuted it and a reviewer restored it into C-1: the synthesis fields stay as the record of that decision.
    expect(of('OBS-POOL-A-W1-R1-2')).toMatchObject({ disposition: 'refuted', synthesisReference: 'none',
      finalDisposition: 'candidate', finalReferences: ['C-1'] })
    expect(of('OBS-POOL-A-W1-R1-1')).toMatchObject({ disposition: 'candidate', finalDisposition: 'candidate', finalReferences: ['C-4'] })
    expect(of('OBS-POOL-A-W1-R1-3')).toMatchObject({ disposition: 'refuted', finalDisposition: 'refuted', finalReferences: [] })
    expect(of('OPEN-OBS-1')).toMatchObject({ finalDisposition: 'candidate', finalReferences: ['REF-OPEN-2'] })
  })

  it('shows <1% for a window that read the same before and after, and no readings for an audit without any', () => {
    const markdown = benchmarkMarkdown(summary)
    expect(markdown).toContain('| pool-a | 0 (0) | 1 (0) | 1 (0) | 1 (1) | 0 (0) | 3 (1) | 7 of 16 | subscription | 5-hour +12%, 7-day <1% |')
    expect(summary.pools[0]!.subscription.find(window => window.window === 'seven_day')).toMatchObject({ usedPercentDifference: 0, comparable: true })
    const unread = benchmarkMarkdown(benchmarkSummary(round4LikeInput({ logs: [] })))
    expect(unread).toContain('| 13 of 28 | subscription | no readings |')
    expect(unread).toContain('| 8 of 16 | subscription | no readings |')
    expect(summary.limitations.join('\n')).toMatch(/per account/)
  })
})

describe('lenses', () => {
  // Wave 0 of pool p1 took lens state-order and of p2 edge-values; coverage tasks have none.
  const lensView = (lens: Readonly<Record<string, string>>): AuditSnapshot => ({ ...snapshot,
    waves: snapshot.waves.map(wave => ({ ...wave, tasks: wave.tasks.map(task =>
      Object.hasOwn(lens, task.taskId) ? { ...task, lens: lens[task.taskId]! } : task) })),
    configuration: { ...snapshot.configuration, lenses: ['state-order', 'edge-values', 'role-powers'] } })
  const dealt = input({ snapshot: lensView({ 'pool-p1-wave-0-research-1': 'state-order', 'pool-p2-wave-0-research-1': 'edge-values' }) })

  it('names the first finder\'s lens in the findings CSV and JSON, empty without one', () => {
    expect(csvRecords(findingsCsv(dealt)).map(row => row.firstLens)).toEqual(['state-order', '', ''])
    const json = findingsJson(dealt)
    expect(json.reportItems.map(item => [item.firstFinder?.lens ?? null, item.foundBy.lenses]))
      .toEqual([['state-order', ['state-order', 'edge-values']], [null, ['none']], [null, []]])
    expect(json.observations.find(item => item.id === 'OBS-3')?.firstTask).toMatchObject({ lens: 'edge-values' })
    expect(json.observations.find(item => item.id === 'COV-1')?.firstTask).toMatchObject({ lens: null })
  })

  it('counts found and unique report items per lens, with tasks without a lens under none', () => {
    const summary = benchmarkSummary(dealt)
    expect(summary.header.lenses).toEqual(['state-order', 'edge-values', 'role-powers'])
    expect(summary.lenses).toEqual([
      { lens: 'state-order', observationsRaised: 2, found: counts({ High: 1, total: 1 }), unique: counts() },
      { lens: 'edge-values', observationsRaised: 1, found: counts({ High: 1, total: 1 }), unique: counts() },
      { lens: 'role-powers', observationsRaised: 0, found: counts(), unique: counts() },
      { lens: 'none', observationsRaised: 1, found: counts({ missing: 1, total: 1 }), unique: counts({ missing: 1, total: 1 }) },
    ])
    expect(benchmarkMarkdown(summary)).toContain('| none | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 0 (0) | 1 (1) | 1 (1) |')
  })

  it('has no per-lens counts for an audit without lenses', () => {
    expect(benchmarkSummary(input()).lenses).toEqual([])
    expect(findingsJson(input()).reportItems.map(item => item.firstFinder?.lens ?? null)).toEqual([null, null, null])
  })
})

describe('partial snapshot', () => {
  it('marks an unfinished audit partial and leaves severity and verification-dependent counts not yet available', () => {
    const running = input({ state: { ...state, status: 'running' } })
    expect(partialWarning('audit-1', running.state)).toMatch(/audit-1 is running; .*partial snapshot/)
    expect(partialWarning('audit-1', state)).toBeNull()
    const findings = findingsJson(running)
    expect(findings.header).toMatchObject({ status: 'running', partial: true })
    expect(findings.reportItems.map(item => [item.severity, item.verified, item.unverifiedReason]))
      .toEqual([['missing', null, 'not-yet-available'], ['missing', null, 'not-yet-available'], ['missing', null, 'not-yet-available']])
    expect(csvRecords(findingsCsv(running)).map(row => row.severity)).toEqual(['missing', 'missing', 'missing'])
    const summary = benchmarkSummary(running)
    expect(summary.header).toMatchObject({ status: 'running', partial: true })
    // Refutations recorded so far still count; anything that needs severity or verification is not yet available.
    expect(summary.report).toEqual({ found: null, unverified: null, unverifiedItems: null,
      refuted: { atSynthesis: 1, afterReview: 1, inVerification: null, total: null }, refutedReferences: null, unrecognizedSeverities: null })
    expect(summary.families[1]).toMatchObject({ observationsRaised: 2, found: null, unique: null, refuted: null })
    const markdown = benchmarkMarkdown(summary)
    expect(markdown).toContain('partial snapshot')
    expect(markdown).toContain('| — | — | — | — | — | — | — | — |')
    expect(benchmarkSummary(input()).header.partial).toBe(false)
  })
})

describe('export commands', () => {
  it('report a wrong command line as a plain usage error that names the problem', () => {
    const thrown = (run: () => unknown): unknown => { try { run() } catch (error) { return error } return null }
    const benchmarkUsage = 'usage: benchmark:export AUDIT_ID --out DIR [--flag-domains a.com,b.org]'
    const findingsUsage = 'usage: findings:export AUDIT_ID --out DIR'
    const prices = thrown(() => parseExportArgs(['audit-1', '--out', 'dir', '--prices', 'p.json'], 'benchmark'))
    expect(prices).toBeInstanceOf(ExportUsageError)
    expect((prices as Error).message).toBe(`unknown option --prices\n${benchmarkUsage}`)
    expect((thrown(() => parseExportArgs(['audit-1', '--out', 'dir', '--flag-domains', 'a.com'], 'findings')) as Error).message)
      .toBe(`unknown option --flag-domains\n${findingsUsage}`)
    expect((thrown(() => parseExportArgs(['audit-1', '--out'], 'findings')) as Error).message).toBe(`--out needs a value\n${findingsUsage}`)
    expect((thrown(() => parseExportArgs(['audit-1', 'audit-2', '--out', 'dir'], 'findings')) as Error).message)
      .toBe(`unexpected argument audit-2\n${findingsUsage}`)
    for (const argv of [['audit-1'], ['Bad/Id', '--out', 'dir'], ['audit-1', '--out', 'dir', '--flag-domains', 'https://a.com']]) {
      expect(thrown(() => parseExportArgs(argv, 'benchmark')), argv.join(' ')).toBeInstanceOf(ExportUsageError)
    }
    // The commands print these without a stack trace and exit 1; any other error keeps its trace.
    for (const file of ['findings-export.ts', 'benchmark-export.ts']) {
      const source = readFileSync(new URL(`../tools/${file}`, import.meta.url), 'utf8')
      expect(source, file).toContain('if (!(error instanceof ExportUsageError)) throw error')
      expect(source, file).toContain('process.exit(1)')
    }
  })

  it('parse their command lines strictly', () => {
    expect(parseExportArgs(['--', 'audit-1', '--out', '/tmp/x', '--flag-domains', 'Example.ORG, *.b.org'], 'benchmark')).toEqual({
      auditId: 'audit-1', out: '/tmp/x', flagDomains: ['example.org', 'b.org'] })
    expect(() => parseExportArgs(['audit-1', '--out', 'dir', '--prices', 'p.json'], 'benchmark')).toThrow('usage: benchmark:export')
    expect(parseExportArgs(['audit-1', '--out', 'dir'], 'findings')).toEqual({ auditId: 'audit-1', out: 'dir' })
    expect(() => parseExportArgs(['audit-1', '--out', 'dir', '--prices', 'p.json'], 'findings')).toThrow('usage: findings:export')
    expect(() => parseExportArgs(['audit-1'], 'benchmark')).toThrow('usage: benchmark:export')
    expect(() => parseExportArgs(['Bad/Id', '--out', 'dir'], 'findings')).toThrow('audit ID')
    expect(() => parseExportArgs(['audit-1', '--out', 'dir', '--flag-domains', 'https://a.com'], 'benchmark')).toThrow('domain')
    expect(() => parseExportArgs(['audit-1', '--out', 'dir', '--flag-domains', ''], 'benchmark')).toThrow('domain')
    expect(() => parseExportArgs(['audit-1', '--out', 'dir', '--write'], 'benchmark')).toThrow('usage')
  })

  it('read the audit, its dashboard view, the final report and (for the benchmark) every attempt log with GET requests only', async () => {
    const own = { ...state, journal: [admitted('discovery', 'wave-0', 'pool-p1-wave-0-research-1', 1),
      admitted('discovery', 'wave-0', 'pool-p1-wave-0-research-1', 2), admitted('synthesis', 'synthesis', 'synthesizer', 1)] }
    const first = 'audit-1/' + '1'.repeat(64), second = 'audit-1/' + '2'.repeat(64)
    const page = (text: string, nextOffset: number, chunkCount: number, mode = 'captured') => ({ events: [
      { at: '2026-11-10T10:00:00.000Z', stream: 'stdout', text }, { at: '2026-11-10T10:00:00.000Z', stream: 'stderr', text: 'noise' }],
      nextOffset, chunkCount, complete: true, truncated: false, mode })
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
      const { pathname, searchParams } = new URL(url)
      const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
      if (pathname === '/v1/runs/audit-1') return reply({ state: own, workflow: { status: 'complete' } })
      if (pathname === '/v1/monitor/runs/audit-1') return reply(snapshot)
      if (pathname === `/v1/monitor/runs/audit-1/artifacts/${reportDigest}`) return reply({ files: { 'finding-draft.md': report } })
      if (pathname === '/v1/monitor/runs/audit-1/agents/synthesizer') return reply({ error: 'agent record integrity mismatch' }, 400)
      expect(pathname).toBe('/v1/monitor/runs/audit-1/agents/pool-p1-wave-0-research-1')
      expect([searchParams.get('stage'), searchParams.get('wave')]).toEqual(['discovery', 'wave-0'])
      const attempt = searchParams.get('attempt'), offset = searchParams.get('offset')
      const attempts = [{ id: second, attempt: 2 }, { id: first, attempt: 1 }]
      if (attempt === null || attempt === second) {
        return reply({ attempts, selectedAttempt: second, incomplete: false,
          logs: offset === '0' ? page('{"a":', 8, 9) : page('1}\n', 9, 9) })
      }
      return reply({ attempts, selectedAttempt: first, incomplete: false, logs: page('{"b":1}\n', 1, 1) })
    })
    const read = (readLogs: boolean) => collectAuditInput({ endpoint: 'https://engine.example', token: 'operator-token',
      auditId: 'audit-1', readLogs, fetch: fetcher as unknown as typeof fetch })
    const findings = await read(false)
    expect(findings.report).toEqual({ markdown: report, artifactDigest: reportDigest })
    expect(findings.logs).toEqual([])
    expect(fetcher.mock.calls.some(([url]) => String(url).includes('/agents/'))).toBe(false)
    const collected = await read(true)
    expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET'
      && new Headers(init?.headers).get('authorization') === 'Bearer operator-token')).toBe(true)
    expect(collected.logs).toEqual([
      { stageId: 'discovery', waveId: 'wave-0', taskId: 'pool-p1-wave-0-research-1', attemptId: first, attempt: 1,
        mode: 'captured', complete: true, truncated: false, stdout: '{"b":1}\n' },
      { stageId: 'discovery', waveId: 'wave-0', taskId: 'pool-p1-wave-0-research-1', attemptId: second, attempt: 2,
        mode: 'captured', complete: true, truncated: false, stdout: '{"a":1}\n' },
      { stageId: 'synthesis', waveId: 'synthesis', taskId: 'synthesizer', attemptId: null, attempt: null,
        mode: 'unreadable', complete: false, truncated: false, stdout: '', error: 'HTTP 400: agent record integrity mismatch' },
    ])
    const denied = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }))
    await expect(collectAuditInput({ endpoint: 'https://engine.example', token: 'wrong', auditId: 'audit-1', readLogs: false,
      fetch: denied as unknown as typeof fetch })).rejects.toThrow('401')
  })
})
