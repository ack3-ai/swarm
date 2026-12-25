/// <reference types="node" />
import { readFile } from 'node:fs/promises'
import { assertAmendmentFrontier, ManifestAmendmentRejected } from '../src/manifest-amendment.js'
import { parseRunCommand } from '../src/run-commands.js'
import { sealReleasePackage } from '../src/release.js'
import type { ReleasePackage, RuntimeRelease } from '../src/contracts.js'
import { loadAuditConfig } from './load-audit-config.js'

const idPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/

/** A sealed release JSON (`release:export` output) or an audit config to seal here. */
async function releaseFrom(path: string): Promise<ReleasePackage> {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'))
  if (value !== null && typeof value === 'object' && 'digest' in value && 'body' in value) return value as ReleasePackage
  return sealReleasePackage(await loadAuditConfig(path))
}

/** Run the engine's fork compatibility check locally, before a fork is sent. */
export async function forkCheck(sourcePath: string, nextPath: string, stageId: string): Promise<{
  ok: boolean, sourceReleaseDigest: string, releaseDigest: string, stageId: string, reason?: string
}> {
  const [previous, next] = await Promise.all([releaseFrom(sourcePath), releaseFrom(nextPath)])
  const stageIndex = previous.body.definition.stages.findIndex(stage => stage.id === stageId)
  if (stageIndex < 1) {
    throw new Error(`stage ${stageId} is not a fork boundary of the source release; use a stage after preflight: `
      + previous.body.definition.stages.slice(1).map(stage => stage.id).join(', '))
  }
  const digests = { sourceReleaseDigest: previous.digest, releaseDigest: next.digest, stageId }
  try {
    assertAmendmentFrontier(previous.body.definition, next.body.definition, { stageIndex, waveIndex: 0 })
  } catch (error) {
    if (!(error instanceof ManifestAmendmentRejected)) throw error
    return { ok: false, ...digests, reason: error.message }
  }
  return { ok: true, ...digests }
}

export interface ControlCall {
  (method: 'GET' | 'POST', path: string, body?: unknown): Promise<Record<string, unknown>>
}

export type ForkBoundaryArgument = { stageId: string } | { checkpointDigest: string } | { sourceFrontier: true }

export function parseForkBoundary(value: string | undefined): ForkBoundaryArgument {
  if (value === 'frontier') return { sourceFrontier: true }
  if (value?.startsWith('checkpoint:') === true) return { checkpointDigest: value.slice('checkpoint:'.length) }
  if (value?.startsWith('stage:') === true && idPattern.test(value.slice('stage:'.length))) return { stageId: value.slice('stage:'.length) }
  throw new Error('fork boundary must be stage:STAGE_ID, checkpoint:DIGEST or frontier')
}

interface ControlsView {
  revision: number
  /** Commands the run has settled; below `revision` while a command is still applying. */
  settledRevision?: number
  status: string
  stateReference: { runId: string, state: { generation: number, digest: string } }
  runtimeRelease?: RuntimeRelease | null
}

function controlsView(value: Record<string, unknown>): ControlsView {
  const view = value as unknown as ControlsView
  if (!Number.isSafeInteger(view.revision) || typeof view.status !== 'string' || view.stateReference?.runId === undefined) {
    throw new Error('controls response lacks the revision, status or stateReference')
  }
  return view
}

/** Recover a stopped audit in one step: cancel it if it failed, then fork it. */
export async function refork(input: {
  call: ControlCall, experimentId: string, auditId: string, releaseDigest: string, boundary: ForkBoundaryArgument,
  runtimeRelease?: RuntimeRelease, stamp?: string, pollMs?: number, maxPolls?: number,
  log?: (line: string) => void, sleep?: (ms: number) => Promise<void>,
}): Promise<Record<string, unknown>> {
  const { call, auditId } = input
  if (!idPattern.test(auditId)) throw new Error('audit ID is invalid')
  if (!/^[a-f0-9]{64}$/.test(input.releaseDigest)) throw new Error('release digest must be 64 hex characters')
  const log = input.log ?? (() => {})
  const sleep = input.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const stamp = input.stamp ?? new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14)
  const commands = `/v1/experiments/${encodeURIComponent(input.experimentId)}/audits/${auditId}/commands`
  let view = controlsView(await call('GET', commands))
  if (view.status === 'running' || view.status === 'created') {
    throw new Error(`audit ${auditId} is ${view.status}; pause and cancel it, or wait for it to finish, before a refork`)
  }
  // A failed audit sends itself a cancel (retire-failed-run): wait for a pending one instead of sending another.
  for (let poll = 0; view.status === 'failed' && (view.settledRevision ?? view.revision) < view.revision
    && poll < (input.maxPolls ?? 120); poll += 1) {
    if (poll === 0) log(`audit ${auditId} is already retiring itself; waiting for its cancel`)
    await sleep(input.pollMs ?? 5_000)
    view = controlsView(await call('GET', commands))
  }
  if (view.status === 'failed') {
    const cancel = parseRunCommand({ id: `refork-cancel-${stamp}`, expectedRevision: view.revision, action: 'cancel',
      scope: { kind: 'audit' }, reason: 'Retire the failed audit before a refork' })
    log(`cancelling failed audit ${auditId} (command ${cancel.id})`)
    let operation: Record<string, unknown>
    try {
      operation = await call('POST', commands, cancel)
      for (let poll = 0; !['applied', 'rejected', 'failed'].includes(String(operation.status)); poll += 1) {
        if (poll >= (input.maxPolls ?? 120)) throw new Error(`cancel ${cancel.id} is still ${String(operation.status)}; check it with: audit0 controls ${auditId} ${cancel.id}`)
        await sleep(input.pollMs ?? 5_000)
        operation = await call('GET', `${commands}/${cancel.id}`)
      }
    } catch (error) {
      // The audit's own cancel may have retired it meanwhile, which refuses this one.
      view = controlsView(await call('GET', commands))
      if (view.status !== 'stopped') throw error
      operation = { status: 'applied' }
      log(`audit ${auditId} was retired meanwhile`)
    }
    if (operation.status !== 'applied') {
      view = controlsView(await call('GET', commands))
      if (view.status !== 'stopped') {
        throw new Error(`cancel ${cancel.id} was ${String(operation.status)}: ${JSON.stringify(operation.detail ?? operation)}`)
      }
      log(`audit ${auditId} was retired by an earlier cancel`)
    } else log(`cancel ${cancel.id} applied`)
    view = controlsView(await call('GET', commands))
  }
  const runtimeRelease = input.runtimeRelease ?? view.runtimeRelease ?? undefined
  if (runtimeRelease === undefined) throw new Error('the audit has no recorded runtime release; pass one as a JSON file')
  // The source's native work retires shortly after its cancel applies; until then the fork is refused
  // ("source requires verified native retirement"). Retry with a new command ID each time.
  for (let poll = 0; ; poll += 1) {
    const fork = parseRunCommand({ id: poll === 0 ? `refork-${stamp}` : `refork-${stamp}-${poll}`, expectedRevision: view.revision,
      action: 'fork', reason: 'Refork after a stopped run', source: view.stateReference, releaseDigest: input.releaseDigest,
      runtimeRelease, ...input.boundary })
    log(`forking ${view.stateReference.runId} at generation ${view.stateReference.state.generation} (command ${fork.id})`)
    try {
      return await call('POST', commands, fork)
    } catch (error) {
      if (!awaitingNativeRetirement(error) || poll >= (input.maxPolls ?? 120)) throw error
      log('the source run is still retiring its native work; retrying the fork')
      await sleep(input.pollMs ?? 5_000)
      view = controlsView(await call('GET', commands))
    }
  }
}

/** True for the fork refusal that only means the source's native work has not retired yet. */
export function awaitingNativeRetirement(error: unknown): boolean {
  const body = (error as { body?: unknown } | null)?.body
  let text = error instanceof Error ? error.message : String(error)
  try { text += ` ${JSON.stringify(body ?? '')}` } catch {}
  return /native retirement|fork-source-unsettled/.test(text)
}
