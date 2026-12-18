import { afterEach, expect, it } from 'vitest'
import { ROUTING_SCHEMA_SQL } from '../src/routing-schema.js'
import { containerEstimate, dashboardOperations } from '../src/dashboard-operations.js'
import { sqliteD1 } from './support/sqlite-d1.js'

const closes: (() => void)[] = []
afterEach(() => closes.splice(0).forEach(close => close()))

function database() {
  const db = sqliteD1()
  closes.push(() => db.sqlite.close())
  for (const sql of ROUTING_SCHEMA_SQL) db.sqlite.exec(sql)
  const run = (runId: string, status: string, auditId: string) => {
    db.sqlite.prepare(`INSERT INTO experiment_runs (run_id, experiment_id, status, state_key, state_generation, updated_at)
      VALUES (?, 'exp', ?, ?, 1, '2026-11-30T00:00:00Z')`).run(runId, status, `runs/${runId}/state`)
    db.sqlite.prepare(`INSERT INTO audit_execution_authority (audit_id, epoch, execution_id, authority_json, command_digest, status, activated_at)
      VALUES (?, 0, ?, '{}', ?, 'active', '2026-11-30T00:00:00Z')`).run(auditId, runId, 'a'.repeat(64))
  }
  const command = (auditId: string, revision: number, operation: Record<string, unknown>) => db.sqlite.prepare(`INSERT INTO audit_run_commands
    (audit_id, revision, command_id, version, operation_json, operation_digest) VALUES (?, ?, ?, 1, ?, ?)`)
    .run(auditId, revision, (operation.command as { id: string }).id, JSON.stringify(operation), 'b'.repeat(64))
  return { ...db, run, command }
}

it('lists problems, commands across the fork lineage, state size and open leases', async () => {
  const db = database()
  db.run('original', 'stopped', 'audit-a'); db.run('fork-1', 'failed', 'fork-1')
  db.command('audit-a', 1, { status: 'applied', acceptedAt: '2026-11-29T10:00:00Z', command: { id: 'pause-1', action: 'pause', reason: 'hold' } })
  db.command('audit-a', 2, { status: 'applied', acceptedAt: '2026-11-29T11:00:00Z', command: { id: 'fork-a', action: 'fork',
    source: { runId: 'original' } }, prepared: { authority: { executionId: 'fork-1' } } })
  db.command('fork-1', 1, { status: 'rejected', acceptedAt: '2026-11-30T09:00:00Z', detail: { code: 'scope-unavailable', message: 'no such pool' },
    command: { id: 'pause-2', action: 'pause' } })
  db.sqlite.prepare(`INSERT INTO runtime_slot_run_leases (run_id, experiment_id, slot_id, runtime_release_json, admitted_at, admission_pool_enabled)
    VALUES ('fork-1', 'exp', 'runtime-07', '{}', '2026-11-30T00:00:00Z', 1)`).run()
  const state = { runId: 'fork-1', rootRunId: 'fork-1', status: 'failed', updatedAt: '2026-11-30T10:00:00Z',
    terminalReason: 'native launch authority conflict', forkOrigin: { source: { runId: 'original' } },
    rejectedAttempts: [{ taskId: 'research-1', attempt: 1, rejectedAt: '2026-11-30T09:30:00Z', diagnostics: ['submission.json is missing'] }] } as any
  const operations = await dashboardOperations({ state, snapshot: { control: undefined, waves: [] } as any, workflow: { status: 'errored', error: { message: 'boom' } },
    observationHealth: [], index: db.d1, bucket: { head: async (key: string) => (key === 'runs/fork-1/state' ? { size: 36_800_000 } : null) } as any, lineageAuditIds: [] })
  expect(operations.lineage).toEqual([{ runId: 'original', auditId: 'audit-a', status: 'stopped' }])
  expect(operations.commands!.map(item => `${item.auditId}/${item.commandId}/${item.status}`))
    .toEqual(['fork-1/pause-2/rejected', 'audit-a/fork-a/applied', 'audit-a/pause-1/applied'])
  expect(operations.stateBytes).toBe(36_800_000)
  expect(operations.leases).toEqual([{ slotId: 'runtime-07', runs: [{ runId: 'fork-1', status: 'failed' }] }])
  expect(operations.problems.map(item => item.kind)).toEqual(['run-failed', 'workflow-error', 'rejected-attempt', 'command-refused'])
  expect(operations.problems.find(item => item.kind === 'command-refused')!.message).toContain('scope-unavailable: no such pool')
  // A failed audit holds its lease until it is cancelled; the problem says so.
  expect(operations.problems[0]!.message).toBe('native launch authority conflict. It keeps its runtime lease until you cancel it (refork cancels it for you).')
})

it('estimates container memory cost from each lane\'s span', () => {
  const task = (key: string, startedAt: string, finishedAt: string) => ({ workspace: { key }, timing: { startedAt, finishedAt, live: false } })
  const estimate = containerEstimate({ waves: [{ tasks: [task('lane-1', '2026-11-30T00:00:00Z', '2026-11-30T01:00:00Z'),
    task('lane-1', '2026-11-30T02:00:00Z', '2026-11-30T03:00:00Z'), task('lane-2', '2026-11-30T00:00:00Z', '2026-11-30T00:30:00Z')] }] } as any, 8_192)
  expect(estimate).toEqual({ laneHours: 3.5, memoryGiB: 8, usd: Number((3.5 * 3600 * 8 * 0.0000025).toFixed(2)) })
})
