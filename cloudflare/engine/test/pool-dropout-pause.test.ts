import { memoryR2 } from './support/memory-r2.js'
import { createControlledMachine } from './support/controlled-machine.js'
import { afterEach, expect, it } from 'vitest'
import { CloudflareRunStore, stateWriter } from '../src/cloudflare-storage.js'
import type { AgentProvider, RunState } from '../src/contracts.js'
import { requestPoolDropoutPause } from '../src/engine-commands.js'
import { nativeWorkspaceKey } from '../src/native-workspace.js'
import { poolDropoutPauseId, poolDropoutToPause } from '../src/pool-dropouts.js'
import { RunCommandJournal } from '../src/run-command-journal.js'
import { runControlResponse } from '../src/run-control-api.js'
import { reconcileRunControls } from '../src/run-control-reconcile.js'
import { AgentAttemptFailure } from '../src/run-errors.js'
import { advanceExperimentOneWave, audit0RunPolicy } from '../src/runner.js'
import { ROUTING_SCHEMA_SQL } from '../src/routing-schema.js'
import { audit0Definition, audit0PackageBody } from './support/audit0-config.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore } from './support/memory-runner.js'
import { sqliteD1 } from './support/sqlite-d1.js'

const closes: Array<() => void> = []
afterEach(() => closes.splice(0).forEach(close => close()))

const usage = { modelCalls: 1 as const, inputTokens: 11, outputTokens: 2, costUsd: 0.01 }
const discovery = audit0Definition.stages.find(stage => stage.kind === 'discovery')!

/** A run whose optional `deepseek` lanes fail every attempt in the waves `failing` selects. */
async function fixture(failing: (wave: number, researcher: number) => boolean) {
  const db = sqliteD1()
  closes.push(() => db.sqlite.close())
  for (const sql of ROUTING_SCHEMA_SQL) db.sqlite.exec(sql)
  const { bucket } = memoryR2()
  const store = new CloudflareRunStore(bucket, bucket, db.d1)
  const release = await store.putRelease(audit0PackageBody)
  const id = 'dropout-audit'
  const owner = await store.activateRootExecution(id, undefined, { id })
  const machine = await createControlledMachine(audit0Definition, release.digest, id, undefined, undefined, owner)
  await machine.start()
  const persist = await stateWriter(store, null)
  await persist(machine.view())
  const journal = new RunCommandJournal(db.d1, id), artifacts = new MemoryArtifactStore()
  const base = new DeterministicAuditProvider(), disposed: { workspaceKey: string, paused: boolean }[] = []
  const provider: AgentProvider = {
    async run(request) {
      const research = request.task.research
      if (request.task.modelPool === 'deepseek' && request.task.optional === true && research !== undefined
        && failing(research.wave, research.researcher)) throw new AgentAttemptFailure('synthetic repeated agent failure', { usage })
      return base.run(request)
    },
    async disposeWorkspace({ workspaceKey }) {
      disposed.push({ workspaceKey, paused: (machine.view().controls?.pauses.length ?? 0) > 0 })
      return { status: 'destroyed' } as never
    },
  }
  const reconcile = () => reconcileRunControls({ machine, journal, persist })
  const advance = async () => {
    await reconcile()
    await advanceExperimentOneWave({ definition: machine.definition, machine, provider, artifactStore: artifacts,
      policy: audit0RunPolicy, reconcileControls: reconcile, onWaveAdmission: (state, options) => persist(state, options),
      requestPoolPause: dropout => requestPoolDropoutPause(db.d1, machine.view(), dropout),
      onCheckpoint: async checkpoint => { await store.putCheckpoint(checkpoint) } })
    await persist(machine.view())
  }
  const deepseek = () => machine.view().discoveryScheduler?.pools.find(pool => pool.poolId === 'deepseek')
  /** Advance until `done`, within a bound. */
  const until = async (done: (state: RunState) => boolean) => {
    for (let step = 0; !done(machine.view()); step++) {
      expect(step).toBeLessThan(80)
      await advance()
    }
  }
  const api = (body: unknown) => runControlResponse(new Request('https://internal/commands', {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), store, db.d1, audit0Definition.id, id)
  const commands = () => db.sqlite.prepare('SELECT DISTINCT command_id FROM audit_run_commands ORDER BY revision').all()
    .map(row => row.command_id as string)
  return { machine, journal, advance, until, deepseek, api, commands, disposed }
}

it('pauses a pool whose lane drops out of two waves in a row, and only once per wave', async () => {
  const f = await fixture((_wave, researcher) => researcher === 1)
  await f.until(state => (state.controls?.pauses.length ?? 0) > 0)
  const state = f.machine.view()
  expect(state.controls!.pauses).toEqual([{ kind: 'pool', poolId: 'deepseek' }])
  // Wave 0 alone did not pause; the repeat in wave 1 did, before the pool's wave 2.
  expect(f.commands()).toEqual(['dropout-pause-w1-deepseek'])
  expect(f.deepseek()).toMatchObject({ nextWaveIndex: 2 })
  expect(state.discoveryScheduler!.admissions.some(admission => admission.poolId === 'deepseek')).toBe(false)
  const pause = (await f.journal.get('dropout-pause-w1-deepseek'))!
  expect(pause).toMatchObject({ status: 'applied', command: { action: 'pause', scope: { kind: 'pool', poolId: 'deepseek' } } })
  expect(pause.command.reason).toContain('in pool deepseek, lane research-1 dropped out of wave 1 and of the wave before it')
  // The paused pool's idle lanes released their containers; `continue` starts fresh ones.
  const lanes = [...new Set(await Promise.all(discovery.waves.flatMap(wave => wave.tasks)
    .filter(task => task.modelPool === 'deepseek').map(task => nativeWorkspaceKey(task))))]
  expect(f.disposed.filter(item => item.paused).map(item => item.workspaceKey).toSorted()).toEqual(lanes.toSorted())
  // The pool stays paused: later steps start nothing in it.
  for (let step = 0; step < 3; step++) await f.advance()
  expect(f.deepseek()).toMatchObject({ nextWaveIndex: 2 })
  expect(f.commands()).toEqual(['dropout-pause-w1-deepseek'])
  // The operator continues the pool: wave 2 runs, and only its own repeat pauses again.
  expect((await f.api({ id: 'continue-deepseek', action: 'continue', expectedRevision: 1, reason: 'synthetic provider fixed',
    scope: { kind: 'pool', poolId: 'deepseek' } })).status).toBe(202)
  await f.until(state => f.commands().length === 3 && (state.controls?.pauses.length ?? 0) > 0)
  expect(f.commands()).toEqual(['dropout-pause-w1-deepseek', 'continue-deepseek', 'dropout-pause-w2-deepseek'])
  expect(f.deepseek()).toMatchObject({ nextWaveIndex: 3 })
}, 60_000)

it('does not pause for a single drop-out, but does when two lanes drop out of one wave', async () => {
  const once = await fixture((wave, researcher) => wave === 0 && researcher === 1)
  await once.until(() => (once.deepseek()?.nextWaveIndex ?? 0) >= 4)
  expect(once.commands()).toEqual([])
  expect(once.machine.view().controls?.pauses ?? []).toEqual([])

  const two = await fixture((wave, researcher) => wave === 1 && researcher !== 3)
  await two.until(state => (state.controls?.pauses.length ?? 0) > 0)
  expect(two.commands()).toEqual(['dropout-pause-w1-deepseek'])
  expect((await two.journal.get('dropout-pause-w1-deepseek'))!.command.reason)
    .toContain('lanes research-1, research-2 dropped out of wave 1')
}, 60_000)

it('ignores drop-outs a fork inherited and other unavailability', () => {
  const pool = (wave: number) => discovery.waves[wave]!.tasks.filter(task => task.modelPool === 'deepseek')
  const record = (taskId: string, runId: string, unavailableReason: string) => ({ taskId, stageId: discovery.id,
    status: 'additive-unavailable', unavailableReason, execution: { runId } })
  const state = (artifacts: unknown[]) => ({ runId: 'child', artifacts, discoveryScheduler: { stageId: discovery.id,
    pools: [{ poolId: 'deepseek', nextWaveIndex: 2 }], admissions: [] } }) as unknown as RunState
  const lane = (wave: number) => pool(wave).find(task => task.research!.researcher === 1)!.id
  expect(poolDropoutToPause(state([record(lane(0), 'child', 'repair-exhausted'), record(lane(1), 'child', 'repair-exhausted')]),
    discovery, 'deepseek')).toMatchObject({ waveIndex: 1, lanes: [1], repeated: [1] })
  expect(poolDropoutToPause(state([record(lane(0), 'parent', 'repair-exhausted'), record(lane(1), 'child', 'repair-exhausted')]),
    discovery, 'deepseek')).toBeNull()
  expect(poolDropoutToPause(state([record(lane(0), 'child', 'discovery-boundary'), record(lane(1), 'child', 'platform-interruption')]),
    discovery, 'deepseek')).toBeNull()
  expect(poolDropoutPauseId({ poolId: 'p'.repeat(100), waveIndex: 3 })).toMatch(/^dropout-pause-w3-p+-[0-9a-f]{8}$/)
  expect(poolDropoutPauseId({ poolId: 'p'.repeat(100), waveIndex: 3 })).toHaveLength(100)
})
