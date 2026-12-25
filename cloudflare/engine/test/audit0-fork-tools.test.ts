import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { forkCheck, parseForkBoundary, refork } from '../tools/audit0-fork-tools.js'
import { sealReleasePackage } from '../src/release.js'
import { audit0PackageBody } from './support/audit0-config.js'

const runtimeRelease = { schemaVersion: 1, id: 'runtime-07', workerService: 'swarm-runtime-07',
  workflowName: 'audit-workflow-runtime-07', frameworkCommit: 'a'.repeat(40),
  workerVersionId: '11111111-1111-4111-8111-111111111111', containerImageDigest: `sha256:${'b'.repeat(64)}` }
const reference = { runId: 'failed-audit', state: { generation: 40, digest: 'c'.repeat(64) } }

function server(status: string) {
  const calls: { method: string, path: string, body?: any }[] = []
  let current = status, revision = 3
  const call = async (method: 'GET' | 'POST', path: string, body?: any) => {
    calls.push({ method, path, body })
    if (method === 'GET' && path.endsWith('/commands')) {
      return { revision, status: current, stateReference: current === 'stopped' ? { ...reference, state: { generation: 41, digest: 'd'.repeat(64) } } : reference, runtimeRelease }
    }
    if (method === 'POST' && body.action === 'cancel') { revision += 1; return { status: 'applying' } }
    if (method === 'GET') { current = 'stopped'; return { status: 'applied' } }
    return { status: 'accepted', command: body }
  }
  return { calls, call }
}

it('cancels a failed audit, waits for the cancel, then forks its retired state', async () => {
  const f = server('failed')
  const result = await refork({ call: f.call, experimentId: 'audit-experiment', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('stage:verification'), stamp: '20261130071200', sleep: async () => {} })
  expect(f.calls.map(call => `${call.method} ${call.path.replace('/v1/experiments/audit-experiment/audits/failed-audit/commands', '…')}`))
    .toEqual(['GET …', 'POST …', 'GET …/refork-cancel-20261130071200', 'GET …', 'POST …'])
  expect(f.calls[1]!.body).toMatchObject({ action: 'cancel', expectedRevision: 3 })
  expect(result).toMatchObject({ status: 'accepted', command: { id: 'refork-20261130071200', action: 'fork',
    expectedRevision: 4, stageId: 'verification', releaseDigest: 'e'.repeat(64), runtimeRelease,
    source: { runId: 'failed-audit', state: { generation: 41 } } } })
})

it('retries the fork while the cancelled source is still retiring its native work', async () => {
  const f = server('failed')
  let refusals = 2
  const call = async (method: 'GET' | 'POST', path: string, body?: any) => {
    if (method === 'POST' && body.action === 'fork' && refusals > 0) {
      refusals -= 1
      f.calls.push({ method, path, body })
      throw Object.assign(new Error('control API refused the request (HTTP 409 Conflict)'),
        { status: 409, body: { error: 'fork-source-unsettled', message: 'non-completed source requires its verified native retirement' } })
    }
    return f.call(method, path, body)
  }
  const lines: string[] = []
  const result = await refork({ call, experimentId: 'x', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('frontier'), stamp: '7', sleep: async () => {}, log: line => lines.push(line) })
  expect(f.calls.filter(entry => entry.body?.action === 'fork').map(entry => entry.body.id)).toEqual(['refork-7', 'refork-7-1', 'refork-7-2'])
  expect(result).toMatchObject({ status: 'accepted', command: { id: 'refork-7-2' } })
  expect(lines.filter(line => line.includes('still retiring'))).toHaveLength(2)
  // Any other refusal is final.
  const other = async (method: 'GET' | 'POST', path: string, body?: any) => {
    if (method === 'POST' && body.action === 'fork') throw Object.assign(new Error('HTTP 409'), { body: { error: 'revision-conflict' } })
    return server('completed').call(method, path, body)
  }
  await expect(refork({ call: other, experimentId: 'x', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('frontier'), stamp: '8', sleep: async () => {} })).rejects.toThrow('HTTP 409')
})

it('waits for a failed audit\'s own cancel, and accepts a cancel refused because the audit was retired meanwhile', async () => {
  // The audit is retiring itself: refork waits instead of sending a second cancel.
  const calls: { method: string, body?: any }[] = []
  let gets = 0
  const self = async (method: 'GET' | 'POST', _path: string, body?: any) => {
    calls.push({ method, body })
    if (method === 'GET') {
      gets += 1
      return gets < 3 ? { revision: 4, settledRevision: 3, status: 'failed', stateReference: reference, runtimeRelease }
        : { revision: 4, settledRevision: 4, status: 'stopped', stateReference: reference, runtimeRelease }
    }
    return { status: 'accepted', command: body }
  }
  const lines: string[] = []
  const result = await refork({ call: self, experimentId: 'x', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('frontier'), stamp: '9', sleep: async () => {}, log: line => lines.push(line) })
  expect(calls.filter(call => call.method === 'POST').map(call => call.body.action)).toEqual(['fork'])
  expect(result).toMatchObject({ command: { action: 'fork', expectedRevision: 4 } })
  expect(lines[0]).toContain('already retiring itself')
  // A cancel sent just as the audit's own one settled is refused; the stopped audit is forked anyway.
  let status = 'failed'
  const raced = async (method: 'GET' | 'POST', _path: string, body?: any) => {
    if (method === 'GET') return { revision: 5, status, stateReference: reference, runtimeRelease }
    if (body.action === 'cancel') {
      status = 'stopped'
      throw Object.assign(new Error('HTTP 409'), { body: { error: 'audit lifecycle does not permit this command' } })
    }
    return { status: 'accepted', command: body }
  }
  await expect(refork({ call: raced, experimentId: 'x', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('frontier'), stamp: '10', sleep: async () => {} })).resolves.toMatchObject({ command: { action: 'fork' } })
  // Any other refusal of the cancel is final.
  const refused = async (method: 'GET' | 'POST', _path: string, body?: any) => {
    if (method === 'GET') return { revision: 5, status: 'failed', stateReference: reference, runtimeRelease }
    if (body.action === 'cancel') throw new Error('HTTP 500')
    return { status: 'accepted', command: body }
  }
  await expect(refork({ call: refused, experimentId: 'x', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('frontier'), stamp: '11', sleep: async () => {} })).rejects.toThrow('HTTP 500')
})

it('forks a completed audit directly and refuses one that is still running', async () => {
  const done = server('completed')
  await refork({ call: done.call, experimentId: 'x', auditId: 'failed-audit', releaseDigest: 'e'.repeat(64),
    boundary: parseForkBoundary('frontier'), stamp: '1' })
  expect(done.calls.map(call => call.method)).toEqual(['GET', 'POST'])
  expect(done.calls[1]!.body).toMatchObject({ action: 'fork', sourceFrontier: true })
  await expect(refork({ call: server('running').call, experimentId: 'x', auditId: 'failed-audit',
    releaseDigest: 'e'.repeat(64), boundary: { sourceFrontier: true } })).rejects.toThrow('is running')
  expect(() => parseForkBoundary('verification')).toThrow('stage:STAGE_ID')
})

it('checks a fork locally and names what a new config changes before the boundary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fork-check-'))
  const source = await sealReleasePackage(audit0PackageBody)
  const moved = structuredClone(audit0PackageBody)
  moved.definition.target.commit = 'f'.repeat(40)
  await writeFile(join(dir, 'source.json'), JSON.stringify(source))
  await writeFile(join(dir, 'same.json'), JSON.stringify(source))
  await writeFile(join(dir, 'moved.json'), JSON.stringify(await sealReleasePackage(moved)))
  const stage = audit0PackageBody.definition.stages[1]!.id
  await expect(forkCheck(join(dir, 'source.json'), join(dir, 'same.json'), stage)).resolves.toMatchObject({ ok: true })
  const refused = await forkCheck(join(dir, 'source.json'), join(dir, 'moved.json'), stage)
  expect(refused).toMatchObject({ ok: false, sourceReleaseDigest: source.digest })
  expect(refused.reason).toContain('changes the audit target at target.commit')
  await expect(forkCheck(join(dir, 'source.json'), join(dir, 'same.json'), 'preflight')).rejects.toThrow('not a fork boundary')
})
