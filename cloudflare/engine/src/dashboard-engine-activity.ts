import type { JournalEvent, RunState } from './contracts.js'

/** One saved engine step, in words, for the dashboard's engine activity list. */
export interface DashboardEngineEvent {
  at: string
  type: string
  label: string
  stageId?: string
  waveId?: string
  taskId?: string
  attempt?: number
  detail?: string
}

export interface DashboardEngineActivity {
  /** Agent attempts admitted and not yet finished. */
  inFlight: readonly { stageId: string; waveId: string; taskId: string; attempt: number; admittedAt: string }[]
  /** The newest saved engine steps, oldest first. */
  events: readonly DashboardEngineEvent[]
}

const labels: Readonly<Record<string, string>> = {
  'run.created': 'Run created',
  'run.started': 'Run started',
  'wave.admitted': 'Wave admitted',
  'agent.attempt-admitted': 'Agent attempt started',
  'agent.attempt-finished': 'Agent attempt ended',
  'task.accepted': 'Result accepted',
  'task.attempt-rejected': 'Attempt rejected',
  'wave.completed': 'Wave completed',
  'stage.ended': 'Stage ended',
  'cursor.advanced': 'Moved to the next wave',
  'checkpoint.sealed': 'Checkpoint saved',
}

const text = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : undefined
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function engineEvent(event: JournalEvent): DashboardEngineEvent {
  const payload = record(event.payload)
  const artifact = record(payload.artifact)
  const stageId = text(payload.stageId ?? artifact.stageId, 120)
  const waveId = text(payload.waveId ?? artifact.waveId, 120)
  const taskId = text(payload.taskId ?? artifact.taskId, 160)
  const attempt = typeof payload.attempt === 'number' ? payload.attempt : undefined
  let detail: string | undefined
  if (event.type === 'stage.ended') {
    detail = [text(payload.from, 80), text(payload.to, 80)].filter(Boolean).join(' → ')
      + (typeof payload.reason === 'string' ? ` (${text(payload.reason, 80)})` : '')
  } else if (event.type === 'task.attempt-rejected' && Array.isArray(payload.diagnostics)) {
    detail = text(payload.diagnostics[0], 300)
  } else if (event.type === 'wave.admitted' && Array.isArray(payload.taskOccurrences)) {
    detail = `${payload.taskOccurrences.length} task(s)`
  } else if (event.type === 'wave.completed' && typeof payload.durationMs === 'number') {
    detail = `${Math.round(payload.durationMs / 60_000)} min`
  }
  return { at: event.at, type: event.type, label: labels[event.type] ?? event.type,
    ...(stageId === undefined ? {} : { stageId }), ...(waveId === undefined ? {} : { waveId }),
    ...(taskId === undefined ? {} : { taskId }), ...(attempt === undefined ? {} : { attempt }),
    ...(detail === undefined || detail === '' ? {} : { detail }) }
}

/** What the engine did last and which agents are running, from the saved state only. */
export function dashboardEngineActivity(state: Pick<RunState, 'journal' | 'inFlightAgentAttempts'>, limit = 40): DashboardEngineActivity {
  return {
    inFlight: (state.inFlightAgentAttempts ?? []).map(item => ({ stageId: item.stageId, waveId: item.waveId,
      taskId: item.taskId, attempt: item.attempt, admittedAt: item.admittedAt })),
    events: state.journal.slice(-limit).map(engineEvent),
  }
}
