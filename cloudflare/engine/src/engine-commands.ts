import { canonicalJson, sha256 } from './canonical.js'
import type { RunState } from './contracts.js'
import { ExecutionAuthorityStore } from './execution-authority.js'
import { poolDropoutPauseId, poolDropoutPauseReason, type PoolDropout } from './pool-dropouts.js'
import { RunCommandJournal } from './run-command-journal.js'
import { parseRunCommand, RunCommandConflict, type RunCommand } from './run-commands.js'
import type { ExecutionControlDeliveryMarker } from './run-control-delivery.js'

// Commands the engine sends itself. They go through the same audit command journal as an operator's,
// so `controls` and the dashboard list them with their reason, and the operator lifts or settles them
// with the usual commands. The engine never applies them directly.

/** The ID of the `cancel` a failed run sends itself. */
export const failedRunRetirementId = 'retire-failed-run'

const reasonLimit = 2000

/** Admit at the current revision. An operator decision can take the revision between the read and
 * the insert: then read again and retry, up to `attempts` times; null when it never fits. */
async function admitAtRevision(journal: RunCommandJournal, value: (revision: number) => RunCommand,
  authority: NonNullable<RunState['executionAuthority']>, attempts: number,
  before?: (command: RunCommand) => Promise<void>): Promise<RunCommand | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const command = value(await journal.revision())
    await before?.(command)
    try {
      await journal.admit(command, authority)
      return command
    } catch (error) {
      if (!(error instanceof RunCommandConflict) || error.code !== 'revision-conflict') throw error
    }
  }
  return null
}

/** Pause a discovery pool whose optional lanes keep dropping out (pool-dropouts.ts). The running
 * Workflow applies the pause in its next control reconciliation, before the pool's next wave; the
 * operator lifts it with `continue` on the same pool scope. Once per pool and wave: after `continue`,
 * only a new drop-out pauses again. */
export async function requestPoolDropoutPause(index: D1Database, state: RunState, dropout: PoolDropout): Promise<void> {
  const authority = state.executionAuthority
  if (authority === undefined || state.status !== 'running') return
  const id = poolDropoutPauseId(dropout)
  const log = (fields: Record<string, unknown>) => console.log(canonicalJson({ schemaVersion: 1, kind: 'pool-dropout-pause',
    runId: state.runId, poolId: dropout.poolId, wave: dropout.wave, lanes: dropout.lanes, repeated: dropout.repeated,
    commandId: id, ...fields }))
  // Best effort: a failed request never fails the run; the pool's next admission asks again.
  try {
    const journal = new RunCommandJournal(index, state.rootRunId)
    if (await journal.get(id) !== null) return
    const reason = poolDropoutPauseReason(dropout).slice(0, reasonLimit)
    const command = await admitAtRevision(journal, revision => parseRunCommand({ id, expectedRevision: revision,
      action: 'pause', scope: { kind: 'pool', poolId: dropout.poolId }, reason }), authority, 3)
    log({ admitted: command !== null })
  } catch (error) {
    log({ admitted: false, error: error instanceof Error ? error.message.slice(0, 300) : String(error) })
  }
}

/** A failed run sends itself the `cancel` an operator would: its native work is stopped and its
 * evidence kept, then its runtime lease is released, instead of its containers staying up (and
 * billed) until someone cancels it. The run ends `stopped`; its reason names the failure. Delivery
 * goes through `register` (the runtime's own coordinator) before admission, as the front door does,
 * so a lost admission is reconciled. Returns the command ID, or null when another cancel is already
 * admitted or the run is not a failed run of this execution. */
export async function requestFailedRunRetirement(index: D1Database, state: RunState,
  register: (marker: ExecutionControlDeliveryMarker) => Promise<void>): Promise<string | null> {
  if (state.status !== 'failed' || state.executionAuthority === undefined || state.runtimeRelease === undefined) return null
  const authority = await new ExecutionAuthorityStore(index).current(state.rootRunId)
  if (authority === null || canonicalJson(authority) !== canonicalJson(state.executionAuthority)) return null
  const journal = new RunCommandJournal(index, state.rootRunId)
  const marker = async (command: RunCommand) => register({ schemaVersion: 1, experimentId: state.experimentId,
    auditId: state.rootRunId, commandId: command.id, commandDigest: await sha256(command),
    expectedRevision: command.expectedRevision, authority })
  const existing = await journal.get(failedRunRetirementId)
  if (existing !== null) {
    // A repeated cleanup only makes sure the delivery is registered.
    await marker(existing.command)
    return existing.command.id
  }
  const revision = await journal.revision()
  for (let pending = (state.controls?.revision ?? 0) + 1; pending <= revision; pending++) {
    if ((await journal.atRevision(pending))?.command.action === 'cancel') return null
  }
  const reason = `Retired by the engine after the run failed: ${state.terminalReason ?? 'no failure reason was recorded'}`
    .slice(0, reasonLimit)
  // One try: the delivery is registered under this command's revision, and a decision that took the
  // revision first is most likely the operator's own cancel.
  const command = await admitAtRevision(journal, next => parseRunCommand({ id: failedRunRetirementId, expectedRevision: next,
    action: 'cancel', scope: { kind: 'audit' }, reason }), authority, 1, marker)
  console.log(canonicalJson({ schemaVersion: 1, kind: 'failed-run-retirement', runId: state.runId,
    commandId: failedRunRetirementId, admitted: command !== null }))
  return command === null ? null : command.id
}
