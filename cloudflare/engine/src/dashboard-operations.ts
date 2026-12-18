import type { ExperimentDefinition, RunState } from './contracts.js'
import type { DashboardDefinition } from './dashboard-release.js'
import type { DashboardSnapshot } from './dashboard-types.js'
import { containerCapacity } from './container-resource-diagnostics.js'
import { isLoginBackoff } from './provider-backoff.js'

/** Something the operator should see without the API: a failure, a refusal, a retry or a wait. */
export interface DashboardProblem {
  kind: 'run-failed' | 'workflow-error' | 'blocked-task' | 'rejected-attempt' | 'provider-backoff' | 'command-refused'
    | 'observation-incident'
  severity: 'error' | 'warning'
  at: string | null
  taskId?: string
  attempt?: number
  message: string
}

/** One control command with its outcome, newest first, across the fork lineage. */
export interface DashboardCommand {
  auditId: string
  commandId: string
  action: string
  status: string
  revision: number
  reason?: string
  detail?: string
  acceptedAt?: string
  updatedAt?: string
}

export interface DashboardOperations {
  problems: DashboardProblem[]
  commands: DashboardCommand[] | null
  /** Bytes of the saved run state; the coordinator refuses control commands above its limit. */
  stateBytes: number | null
  /** Container memory cost estimate: each lane's span from its first start to its last finish, at the sealed size. */
  containerEstimate: { laneHours: number, memoryGiB: number, usd: number } | null
  /** Open runtime slot leases, by slot. */
  leases: { slotId: string, runs: { runId: string, status: string | null }[] }[] | null
  /** The runs this one was forked from, oldest first, read from the index without loading their states. */
  lineage: { runId: string, auditId: string, status: string | null }[]
}

/** Follow fork commands back through the index: each source run's audit, then the run it was forked from. */
export async function forkLineage(index: Pick<D1Database, 'prepare'>, state: Pick<RunState, 'forkOrigin'>): Promise<DashboardOperations['lineage']> {
  const chain: DashboardOperations['lineage'] = []
  let runId: string | null | undefined = state.forkOrigin?.source.runId
  try {
    for (let depth = 0; typeof runId === 'string' && depth < 8 && !chain.some(item => item.runId === runId); depth++) {
      const owner = await index.prepare(`SELECT owner.audit_id, run.status FROM audit_execution_authority owner
        LEFT JOIN experiment_runs run ON run.run_id = owner.execution_id WHERE owner.execution_id = ?1 LIMIT 1`)
        .bind(runId).first<{ audit_id: string, status: string | null }>()
      if (owner === null) break
      chain.unshift({ runId, auditId: owner.audit_id, status: owner.status })
      const parent: { source: string | null } | null = await index.prepare(`SELECT json_extract(operation_json, '$.command.source.runId') AS source
        FROM audit_run_commands WHERE json_extract(operation_json, '$.command.action') = 'fork'
          AND json_extract(operation_json, '$.prepared.authority.executionId') = ?1 LIMIT 1`)
        .bind(runId).first<{ source: string | null }>()
      runId = parent?.source
    }
  } catch { /* A partial lineage is still shown. */ }
  return chain
}

/** Cloudflare Containers memory price (November 2026), usually the largest part of a container bill. */
export const CONTAINER_MEMORY_USD_PER_GIB_SECOND = 0.0000025

const text = (value: unknown, max = 400) => typeof value === 'string' ? value.slice(0, max) : undefined

function problems(state: RunState, snapshot: Pick<DashboardSnapshot, 'control'>, workflow: unknown,
  observationHealth: readonly { taskId: string, attempt: number, status: string, incidentSince: string | null,
    lastFailedOperation: string | null }[], commands: readonly DashboardCommand[] | null): DashboardProblem[] {
  const list: DashboardProblem[] = []
  if (state.status === 'failed') {
    // A failed audit keeps its workspaces and runtime lease for a fork until it is cancelled.
    list.push({ kind: 'run-failed', severity: 'error', at: state.updatedAt ?? null,
      message: `${(text(state.terminalReason, 1_000) ?? 'The run failed without a recorded reason').replace(/\.?$/, '.')} `
        + 'It keeps its runtime lease until you cancel it (refork cancels it for you).' })
  }
  const error = workflow !== null && typeof workflow === 'object' ? (workflow as { status?: unknown, error?: unknown }) : undefined
  if (error !== undefined && ['errored', 'terminated'].includes(String(error.status)) && error.error !== undefined) {
    const detail = typeof error.error === 'object' && error.error !== null ? (error.error as { message?: unknown }).message : error.error
    list.push({ kind: 'workflow-error', severity: 'error', at: null,
      message: `Workflow ${String(error.status)}: ${text(detail, 600) ?? 'no message'}` })
  }
  for (const task of snapshot.control?.blockedTasks ?? []) {
    list.push({ kind: 'blocked-task', severity: 'error', at: null, taskId: task.taskId, message: `${task.category}: ${task.message}` })
  }
  for (const item of observationHealth.filter(value => value.status === 'unresolved')) {
    list.push({ kind: 'observation-incident', severity: 'warning', at: item.incidentSince, taskId: item.taskId, attempt: item.attempt,
      message: `The agent process cannot be observed${item.lastFailedOperation === null ? '' : ` (${item.lastFailedOperation})`}.` })
  }
  for (const rejection of (state.rejectedAttempts ?? []).slice(-30).toReversed()) {
    const backoff = rejection.providerBackoff
    list.push(backoff !== undefined
      ? { kind: 'provider-backoff', severity: isLoginBackoff(backoff.signature) ? 'error' : 'warning', at: rejection.rejectedAt,
        taskId: rejection.taskId, attempt: rejection.attempt,
        message: isLoginBackoff(backoff.signature)
          ? `Login failed (${backoff.signature}): upload a new login for this provider; the task retries in ${Math.round(backoff.delayMs / 60_000)} min and waits up to 12 h in total.`
          : `Provider backoff (${backoff.signature}): the next launch waits ${Math.round(backoff.delayMs / 1000)} s.` }
      : { kind: 'rejected-attempt', severity: 'warning', at: rejection.rejectedAt, taskId: rejection.taskId, attempt: rejection.attempt,
        message: (rejection.diagnostics ?? []).slice(0, 3).map(value => value.slice(0, 300)).join(' | ') || 'Rejected without diagnostics.' })
  }
  for (const command of commands ?? []) {
    if (command.status !== 'rejected' && command.status !== 'failed') continue
    list.push({ kind: 'command-refused', severity: 'error', at: command.updatedAt ?? null,
      message: `${command.action} ${command.commandId} was ${command.status}${command.detail === undefined ? '' : `: ${command.detail}`}` })
  }
  return list
}

async function commandsFor(index: Pick<D1Database, 'prepare'>, auditIds: readonly string[]): Promise<DashboardCommand[] | null> {
  try {
    const rows: DashboardCommand[] = []
    for (const auditId of auditIds) {
      const result = await index.prepare(`SELECT revision, operation_json FROM audit_run_commands current
        WHERE audit_id = ?1 AND version = (SELECT MAX(version) FROM audit_run_commands latest
          WHERE latest.audit_id = current.audit_id AND latest.command_id = current.command_id)
        ORDER BY revision DESC LIMIT 50`).bind(auditId).all<{ revision: number, operation_json: string }>()
      for (const row of result.results) {
        const operation = JSON.parse(row.operation_json) as { status?: unknown, acceptedAt?: unknown, updatedAt?: unknown,
          detail?: { code?: unknown, message?: unknown }, command?: { id?: unknown, action?: unknown, reason?: unknown } }
        if (typeof operation.command?.id !== 'string' || typeof operation.command.action !== 'string') continue
        const detail = operation.detail === undefined ? undefined
          : [text(operation.detail.code, 80), text(operation.detail.message, 400)].filter(Boolean).join(': ')
        const reason = text(operation.command.reason, 300), acceptedAt = text(operation.acceptedAt, 40), updatedAt = text(operation.updatedAt, 40)
        rows.push({ auditId, commandId: operation.command.id, action: operation.command.action, status: String(operation.status),
          revision: row.revision, ...(reason === undefined ? {} : { reason }), ...(detail ? { detail } : {}),
          ...(acceptedAt === undefined ? {} : { acceptedAt }), ...(updatedAt === undefined ? {} : { updatedAt }) })
      }
    }
    return rows.toSorted((left, right) => (right.acceptedAt ?? '').localeCompare(left.acceptedAt ?? '') || right.revision - left.revision)
  } catch { return null }
}

async function stateBytes(index: Pick<D1Database, 'prepare'>, bucket: Partial<Pick<R2Bucket, 'head'>>, runId: string): Promise<number | null> {
  if (typeof bucket.head !== 'function') return null
  try {
    const row = await index.prepare('SELECT state_key FROM experiment_runs WHERE run_id = ?1').bind(runId).first<{ state_key: string }>()
    if (row === null) return null
    return (await bucket.head(row.state_key))?.size ?? null
  } catch { return null }
}

async function openLeases(index: Pick<D1Database, 'prepare'>): Promise<DashboardOperations['leases']> {
  try {
    const result = await index.prepare(`SELECT lease.slot_id, lease.run_id, run.status FROM runtime_slot_run_leases lease
      LEFT JOIN experiment_runs run ON run.run_id = lease.run_id WHERE lease.released_at IS NULL
      ORDER BY lease.slot_id, lease.run_id LIMIT 200`).all<{ slot_id: string, run_id: string, status: string | null }>()
    const bySlot = new Map<string, { runId: string, status: string | null }[]>()
    for (const row of result.results) bySlot.set(row.slot_id, [...bySlot.get(row.slot_id) ?? [], { runId: row.run_id, status: row.status }])
    return [...bySlot.entries()].map(([slotId, runs]) => ({ slotId, runs }))
  } catch { return null }
}

/** The audit's sealed container memory, or undefined for the default size. The dashboard
 * definition keeps the target under its configuration. */
export function sealedContainerMemoryMiB(definition: Pick<DashboardDefinition, 'configuration'>): number | undefined {
  const target = definition.configuration?.target as ExperimentDefinition['target'] | undefined
  return target?.runtime?.container?.memoryMiB
}

/** Each lane's container from its first task start to its last finish (or now), at the sealed size. */
export function containerEstimate(snapshot: Pick<DashboardSnapshot, 'waves'>, memoryMiB: number, now = Date.now()) {
  const spans = new Map<string, { start: number, end: number }>()
  for (const task of snapshot.waves.flatMap(wave => wave.tasks)) {
    const key = task.workspace?.key
    const start = Date.parse(task.timing?.startedAt ?? ''), end = task.timing?.live === true ? now : Date.parse(task.timing?.finishedAt ?? '')
    if (key === undefined || !Number.isFinite(start) || !Number.isFinite(end) || end < start) continue
    const span = spans.get(key)
    spans.set(key, span === undefined ? { start, end } : { start: Math.min(span.start, start), end: Math.max(span.end, end) })
  }
  if (spans.size === 0) return null
  const seconds = [...spans.values()].reduce((total, span) => total + (span.end - span.start) / 1000, 0)
  const memoryGiB = memoryMiB / 1024
  return { laneHours: Number((seconds / 3600).toFixed(2)), memoryGiB, usd: Number((seconds * memoryGiB * CONTAINER_MEMORY_USD_PER_GIB_SECOND).toFixed(2)) }
}

export async function dashboardOperations(input: {
  state: RunState, snapshot: Pick<DashboardSnapshot, 'control' | 'waves'>, workflow: unknown,
  observationHealth: Parameters<typeof problems>[3], index: Pick<D1Database, 'prepare'>,
  bucket: Partial<Pick<R2Bucket, 'head'>>, lineageAuditIds: readonly string[], memoryMiB?: number | undefined,
}): Promise<DashboardOperations> {
  const lineage = await forkLineage(input.index, input.state)
  const auditIds = [...new Set([input.state.rootRunId, ...input.lineageAuditIds, ...lineage.map(item => item.auditId)])]
  const [commands, bytes, leases] = await Promise.all([commandsFor(input.index, auditIds),
    stateBytes(input.index, input.bucket, input.state.runId), openLeases(input.index)])
  return {
    problems: problems(input.state, input.snapshot, input.workflow, input.observationHealth, commands),
    commands, stateBytes: bytes, leases, lineage,
    containerEstimate: containerEstimate(input.snapshot, input.memoryMiB ?? containerCapacity.memoryMiB),
  }
}
