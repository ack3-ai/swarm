import type { SteeringAssignment, SteeringVerdict, TaskDefinition } from './contracts.js'

// The steering pieces that the container's ack3-submit check needs (bundled into container/submission-check.bundle.mjs):
// names, limits and the hand-off checks, but no prompt text, so that editing the judge's or the lanes' texts in
// steering.ts never changes the image.

export const STEERING_ROLE = 'steering'
export const STEERING_KINDS = ['gap', 'variant', 'deepen', 'method', 'continue'] as const
/** Hand-off limits: what one lane's prompt gains is at most one brief and the covered list. */
export const STEERING_BRIEF_MAX_CHARS = 1_500
export const STEERING_COVERED_MAX_ITEMS = 20
export const STEERING_COVERED_ITEM_MAX_CHARS = 160
export const STEERING_MAX_ASSIGNMENTS = 256
export const RECON_LEADS_FILE = 'recon/leads.md'
export const RECON_LEADS_PATH = `/workspace/accepted/${RECON_LEADS_FILE}`

export function isSteeringTask(task: Pick<TaskDefinition, 'promptKind' | 'research'>): boolean {
  return task.promptKind === 'research' && task.research?.role === STEERING_ROLE
}

/** The judge's hand-off, checked: shapes, limits, known lanes and one assignment per lane. */
export function parseSteeringVerdict(value: unknown, steers: readonly { pool: string; lanes: number }[] | undefined,
  issues: string[]): SteeringVerdict | undefined {
  const label = 'submission.steering'
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    issues.push(`${label} must be an object with newObservations, repeats, assignments and covered`)
    return undefined
  }
  const record = value as Record<string, unknown>
  const keys = ['assignments', 'covered', 'newObservations', 'repeats']
  const extra = Object.keys(record).filter(key => !keys.includes(key))
  if (extra.length > 0) issues.push(`${label} has unknown keys: ${extra.join(', ')}`)
  const count = (key: string) => {
    const number = record[key]
    if (!Number.isSafeInteger(number) || (number as number) < 0) {
      issues.push(`${label}.${key} must be a whole number of 0 or more`)
      return undefined
    }
    return number as number
  }
  const newObservations = count('newObservations'), repeats = count('repeats')
  if (newObservations !== undefined && repeats !== undefined && repeats > newObservations) {
    issues.push(`${label}.repeats cannot be more than newObservations`)
  }
  const assignments: SteeringAssignment[] = []
  if (!Array.isArray(record.assignments) || record.assignments.length > STEERING_MAX_ASSIGNMENTS) {
    issues.push(`${label}.assignments must be a list of at most ${STEERING_MAX_ASSIGNMENTS}`)
  } else {
    for (const [index, item] of record.assignments.entries()) {
      const at = `${label}.assignments[${index}]`
      if (item === null || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).toSorted().join() !== 'brief,kind,lane,pool') {
        issues.push(`${at} must have exactly pool, lane, kind and brief`)
        continue
      }
      const { pool, lane, kind, brief } = item as Record<string, unknown>
      const known = steers?.find(value => value.pool === pool)
      if (typeof pool !== 'string' || (steers !== undefined && known === undefined)) {
        issues.push(`${at}.pool must be a pool of the Lanes table${steers === undefined ? '' : ` (${steers.map(value => value.pool).join(', ')})`}`)
        continue
      }
      if (!Number.isSafeInteger(lane) || (lane as number) < 1 || (known !== undefined && (lane as number) > known.lanes)) {
        issues.push(`${at}.lane must be a lane of pool ${pool} (1 to ${known?.lanes ?? 64})`)
        continue
      }
      if (!STEERING_KINDS.includes(kind as SteeringAssignment['kind'])) {
        issues.push(`${at}.kind must be one of ${STEERING_KINDS.join(', ')}`)
        continue
      }
      if (typeof brief !== 'string' || brief.trim() === '' || brief.trim().length > STEERING_BRIEF_MAX_CHARS) {
        issues.push(`${at}.brief must be text of at most ${STEERING_BRIEF_MAX_CHARS} characters`)
        continue
      }
      if (assignments.some(value => value.pool === pool && value.lane === lane)) {
        issues.push(`${at}: pool ${pool} lane ${String(lane)} has more than one assignment`)
        continue
      }
      assignments.push({ pool, lane: lane as number, kind: kind as SteeringAssignment['kind'], brief: brief.trim() })
    }
  }
  const covered: string[] = []
  if (!Array.isArray(record.covered) || record.covered.length > STEERING_COVERED_MAX_ITEMS) {
    issues.push(`${label}.covered must be a list of at most ${STEERING_COVERED_MAX_ITEMS} items`)
  } else {
    for (const [index, item] of record.covered.entries()) {
      if (typeof item !== 'string' || item.trim() === '' || item.trim().length > STEERING_COVERED_ITEM_MAX_CHARS || /[\r\n]/.test(item.trim())) {
        issues.push(`${label}.covered[${index}] must be one line of at most ${STEERING_COVERED_ITEM_MAX_CHARS} characters`)
      } else covered.push(item.trim())
    }
  }
  return newObservations === undefined || repeats === undefined ? undefined
    : { newObservations, repeats, assignments, covered }
}

/** Issue for a steering task with an advisor that never asked it (checked where the call count is known). */
export function steeringAdvisorIssue(task: Pick<TaskDefinition, 'promptKind' | 'research' | 'advisor'>, advisorCalls: number | undefined): string | undefined {
  if (!isSteeringTask(task) || task.advisor === undefined || advisorCalls === undefined || advisorCalls > 0) return undefined
  return 'your pool has an advisor: before you hand off, ask it once to review your assignments '
    + '(`ack3-advise "Review these lane assignments: what would you change, add or drop?" --file PATH:1-END` with your '
    + 'whole steering file), update the file and the hand-off with what you keep, then run ack3-submit again'
}
