/**
 * Computed severity. With `computedSeverity`, the verifier answers fixed fact questions for every
 * reference–observation pair it tests, and this table, not a model, turns the answers into a severity. The
 * reporter must use it. The table weighs loss size, external conditions, and whether an admin can recover.
 */
import type { ArtifactRecord, SeverityFacts, VerificationOutcome } from './contracts.js'

export const SEVERITY_FACT_CHOICES = {
  inBaseVersion: ['yes', 'no', 'not-a-diff-audit'],
  reachableInDeployment: ['yes', 'no'],
  whoCanTrigger: ['anyone', 'normal-user', 'privileged-role', 'only-the-victim'],
  documentedAsIntended: ['yes', 'no'],
  impact: ['stolen-funds', 'locked-funds', 'takeover', 'unusable', 'disruption', 'leftover-funds', 'wrong-record', 'none'],
  loss: ['large', 'moderate', 'small', 'negligible', 'none'],
  conditions: ['none', 'realistic', 'rare'],
  adminRecoverable: ['yes', 'no'],
} as const
/** Written into the reporter's workspace; the reporting instruction names it. */
export const COMPUTED_SEVERITY_PATH = '/workspace/results/computed-severity.md'
export const SEVERITY_FACT_KEYS = [...Object.keys(SEVERITY_FACT_CHOICES), 'evidence'] as const
export const COMPUTED_SEVERITIES = ['Informational', 'Low', 'Medium', 'High', 'Critical'] as const
export type ComputedSeverity = (typeof COMPUTED_SEVERITIES)[number]
export type SeverityVerdict = { severity: ComputedSeverity } | { excluded: string }

/** The fixed table. Exclusions first: they are not report items, whatever their impact. */
export function computeSeverity(facts: SeverityFacts): SeverityVerdict {
  if (facts.inBaseVersion === 'yes') return { excluded: 'pre-existing: the same code is in the base version' }
  if (facts.reachableInDeployment === 'no') return { excluded: 'hypothetical: the deployment lacks the needed route, token or setting' }
  if (facts.documentedAsIntended === 'yes') return { excluded: 'documented as intended' }
  if (facts.whoCanTrigger === 'privileged-role') return { excluded: 'needs a privileged role' }
  if (facts.whoCanTrigger === 'only-the-victim') return { excluded: "only the victim's own action triggers it" }
  if (['stolen-funds', 'locked-funds', 'takeover'].includes(facts.impact)) {
    if (facts.loss === 'none') return { severity: 'Informational' }
    if (facts.loss === 'negligible' || facts.conditions === 'rare' || facts.adminRecoverable === 'yes') return { severity: 'Low' }
    if (facts.loss === 'small') return { severity: 'Medium' }
    // Locked funds rate High at most; Critical needs stolen funds or a takeover, with no conditions.
    if (facts.loss === 'large' && facts.conditions === 'none' && facts.impact !== 'locked-funds') return { severity: 'Critical' }
    return { severity: 'High' }
  }
  if (facts.impact === 'unusable') {
    return { severity: facts.conditions === 'rare' || facts.adminRecoverable === 'yes' ? 'Low' : 'Medium' }
  }
  if (facts.impact === 'disruption' || facts.impact === 'leftover-funds') return { severity: 'Low' }
  return { severity: 'Informational' }
}

/** Parse and check one outcome's facts; issues name the field. */
export function parseSeverityFacts(raw: unknown, label: string, issues: string[]): SeverityFacts | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push(`${label} must be an object with ${SEVERITY_FACT_KEYS.join(', ')}`)
    return null
  }
  const value = raw as Record<string, unknown>
  const unknown = Object.keys(value).filter(key => !(SEVERITY_FACT_KEYS as readonly string[]).includes(key))
  if (unknown.length > 0) issues.push(`${label} has unknown fields: ${unknown.join(', ')}`)
  let valid = unknown.length === 0
  for (const [key, choices] of Object.entries(SEVERITY_FACT_CHOICES)) {
    if (!(choices as readonly unknown[]).includes(value[key])) {
      issues.push(`${label}.${key} must be one of ${choices.join(', ')}`)
      valid = false
    }
  }
  if (typeof value.evidence !== 'string' || value.evidence.trim().length < 8) {
    issues.push(`${label}.evidence must say, with file references, why each answer holds`)
    valid = false
  }
  return valid ? value as unknown as SeverityFacts : null
}

const rank = (severity: ComputedSeverity) => COMPUTED_SEVERITIES.indexOf(severity)

/** Per reference: the highest severity of its reproduced pairs, or why none is reportable. Unreproduced pairs do not count. */
export function referenceSeverities(outcomes: readonly VerificationOutcome[]): Map<string, SeverityVerdict> {
  const result = new Map<string, SeverityVerdict>()
  for (const outcome of outcomes) {
    if (outcome.behavior !== 'reproduced' || outcome.severityFacts === undefined) continue
    const verdict = computeSeverity(outcome.severityFacts)
    const prior = result.get(outcome.reference)
    if (prior === undefined || ('excluded' in prior && 'severity' in verdict)
      || ('severity' in prior && 'severity' in verdict && rank(verdict.severity) > rank(prior.severity))) {
      result.set(outcome.reference, verdict)
    }
  }
  return result
}

export function verifiedOutcomes(artifacts: readonly ArtifactRecord[]): VerificationOutcome[] {
  return artifacts.filter(artifact => artifact.status === 'accepted').flatMap(artifact => artifact.protocol.verificationOutcomes ?? [])
}

/** The reporter's reference table, /workspace/results/computed-severity.md. */
export function computedSeverityMarkdown(outcomes: readonly VerificationOutcome[]): string {
  const verdicts = referenceSeverities(outcomes)
  const rows = [...verdicts.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([reference, verdict]) => `| ${reference} | ${'severity' in verdict ? verdict.severity : `Not reported: ${verdict.excluded}`} |`)
  const unreproduced = [...new Set(outcomes.map(outcome => outcome.reference))].filter(reference => !verdicts.has(reference)).sort()
  return ['# Computed severity', '',
    "Computed by Swarm from the verifier's answers in verification.md; the highest reproduced pair decides.", '',
    '| Reference | Severity |', '|---|---|', ...rows,
    ...(unreproduced.length > 0 ? ['', `Not reproduced, so no computed severity: ${unreproduced.join(', ')}.`] : []), ''].join('\n')
}

/** The references a "## Report item ..." heading names, from the text before its first ":". */
export function reportItemReferences(heading: string, known: ReadonlySet<string>): string[] {
  const names = heading.replace(/^#+\s*Report item\s+/i, '').split(':')[0] ?? ''
  return [...new Set(names.toUpperCase().split(/[\s,;/&+]+/).filter(token => known.has(token)))]
}

/** The first word of a "Severity:" line, as a computed severity; Info counts as Informational. */
export function writtenSeverity(line: string): ComputedSeverity | null {
  const word = (line.replace(/^\W*Severity\W*:?\W*/i, '').trim().split(/\s+/)[0] ?? '').replace(/[^A-Za-z]/g, '').toLowerCase()
  const name = word === 'info' ? 'informational' : word
  return COMPUTED_SEVERITIES.find(severity => severity.toLowerCase() === name) ?? null
}

/** Issues for report items whose Severity line differs from the computed one, or that are not reportable. */
export function reportSeverityIssues(report: string, outcomes: readonly VerificationOutcome[]): string[] {
  const verdicts = referenceSeverities(outcomes)
  const known = new Set(outcomes.map(outcome => outcome.reference))
  const lines = report.split('\n'), issues: string[] = []
  const headings = lines.map((line, index) => ({ line, index })).filter(({ line }) => /^#{1,6}\s/.test(line))
  for (const [position, { line, index }] of headings.entries()) {
    if (!/^##\s+Report item\s/i.test(line)) continue
    const level = line.match(/^#+/)![0].length
    const end = headings.slice(position + 1).find(next => next.line.match(/^#+/)![0].length <= level)?.index ?? lines.length
    const references = reportItemReferences(line, known).filter(reference => verdicts.has(reference))
    if (references.length === 0) continue
    const reportable = references.map(reference => verdicts.get(reference)!).filter(verdict => 'severity' in verdict)
    const heading = line.trim()
    if (reportable.length === 0) {
      issues.push(`${heading}: not reportable by the verifier's facts (${references.map(reference =>
        `${reference}: ${(verdicts.get(reference) as { excluded: string }).excluded}`).join('; ')}); list it under "Not reported" instead`)
      continue
    }
    const expected = reportable.map(verdict => (verdict as { severity: ComputedSeverity }).severity)
      .reduce((highest, severity) => rank(severity) > rank(highest) ? severity : highest)
    const severityLine = lines.slice(index + 1, end).find(text => /^\W*Severity\W*:/i.test(text.trim()))
    const written = severityLine === undefined ? null : writtenSeverity(severityLine.trim())
    if (written !== expected) {
      issues.push(`${heading}: its Severity line must say ${expected}, the computed severity (computed-severity.md)`
        + `${written === null ? '' : `, not ${written}`}`)
    }
  }
  return issues
}
