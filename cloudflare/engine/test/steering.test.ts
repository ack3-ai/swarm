import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { canonicalJson } from '../src/canonical.js'
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type {
  ArtifactRecord, DiscoverySchedulerState, ExperimentDefinition, RunState, SteeringVerdict, TaskDefinition, WaveReceipt,
} from '../src/contracts.js'
import { discoveryAdmissionAllowed, discoveryClosureDecision } from '../src/discovery-policy.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { createAudit0RunPolicy, runNextWave } from '../src/runner.js'
import {
  DEFAULT_STEERING_ASSIGNMENT, DEFAULT_STEERING_INSTRUCTIONS, DEFAULT_STEERING_SYNTHESIS, poolLane, RECON_LEADS_FILE,
  STEERING_BRIEF_MAX_CHARS, STEERING_DEFAULTS, steeringAdvisorIssue, steeringStop,
} from '../src/steering.js'
import { readSubmission, SUBMISSION_PATH } from '../src/submission.js'
import { checkSubmissionFiles, submitCheckContext } from '../src/submission-check.js'
import { validateReleasePackage } from '../src/validation.js'
import { createControlledMachine } from './support/controlled-machine.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore, runExperiment } from './support/memory-runner.js'
import { restoreSelected } from './support/selected-snapshots.js'

// Feature: modelPools[].steering — one pool is a judge. After each discovery wave it keeps a root-cause ledger and
// writes each other lane's assignment for its next wave, which goes into that lane's prompt. Lanes wait for the
// judge's run of the wave they finished; flat runs stop discovery.
const deadline = '2026-12-08T00:00:00.000Z'
const [luna, deepseek] = document.modelPools
function manifest(judge: Record<string, unknown> | null = {}, extra: Record<string, unknown> = {}, waves = 5): any {
  const value: any = structuredClone(document)
  value.id = 'steering'
  value.maxDiscoveryWaves = waves
  value.modelPools = [{ ...luna, agents: 2 }, { ...deepseek, agents: 2 },
    ...(judge === null ? [] : [{ ...deepseek, id: 'judge', agents: 1, required: false, steering: true, ...judge }])]
  Object.assign(value.limits, { maxModelCalls: 10_000, maxInputTokens: 100_000_000, maxOutputTokens: 100_000_000, maxCostUsd: 10_000 })
  return { ...value, ...extra }
}
const definition = (judge: Record<string, unknown> | null = {}, extra: Record<string, unknown> = {}, waves = 5) =>
  compile(manifest(judge, extra, waves), prompts).definition
const discovery = (value: ExperimentDefinition) => value.stages.find(stage => stage.kind === 'discovery')!
const poolTasks = (value: ExperimentDefinition, pool: string) => discovery(value).waves.flatMap(wave => wave.tasks
  .filter(task => task.modelPool === pool))
const verdict = (run: number, extra: Partial<SteeringVerdict> = {}): SteeringVerdict => ({
  newObservations: 4, repeats: run === 0 ? 0 : 4,
  assignments: [{ pool: 'deepseek', lane: 1, kind: run === 0 ? 'gap' : 'variant', brief: `Run ${run} brief: src/HelloVault.sol deposit.` }],
  covered: ['RC-1 src/HelloVault.sol withdraw: missing authorization (confirmed)'], ...extra })

function steeringArtifact(task: TaskDefinition, value: SteeringVerdict): ArtifactRecord {
  const path = task.output.requiredFiles[0]!
  return { id: `discovery/${task.id}`, stageId: 'discovery', waveId: `wave-${task.research!.wave}`, taskId: task.id, status: 'accepted',
    actorId: 'judge', model: task.model, provider: 'provider-a', promptDigest: 'a'.repeat(64), contentDigest: 'c'.repeat(64),
    uri: `memory://${task.id}`, files: [path, SUBMISSION_PATH], assertions: [],
    protocol: { research: { role: 'steering', buildsOn: 'none', materialHighCriticalDelta: false, observations: [], leadChecks: [],
      steering: value } },
    usage: { modelCalls: 1, inputTokens: 1, outputTokens: 1, costUsd: 0 } }
}
const documentPath = (task: TaskDefinition) => `/workspace/accepted/by-task/${task.id}/${task.output.requiredFiles[0]}`

describe('steering', () => {
  const plain = definition(null)
  const steered = definition()
  const judge = poolTasks(steered, 'judge')

  it('leaves releases without a steering pool unchanged, even with steering texts in the prompt file', () => {
    expect(plain).not.toHaveProperty('steering')
    for (const key of ['steeringInstructions', 'steeringAssignment', 'steeringSynthesis', 'leadsNote', 'reconLeads']) {
      expect(plain.prompts).not.toHaveProperty(key)
    }
    const overrides = { ...prompts, instructions: { steeringInstructions: 'Unused {{THRESHOLD}}.', leadsNote: 'Unused {{FILE}} {{LEAD}}.' } }
    expect(canonicalJson(compile(manifest(null), overrides).definition)).toBe(canonicalJson(plain))
  })

  it('seals the policy with its defaults, and one judge task per wave but the last that lists the lanes it assigns', () => {
    expect(steered.steering).toEqual({ poolId: 'judge', ...STEERING_DEFAULTS })
    expect(steered.prompts).toMatchObject({ steeringInstructions: DEFAULT_STEERING_INSTRUCTIONS,
      steeringAssignment: DEFAULT_STEERING_ASSIGNMENT, steeringSynthesis: DEFAULT_STEERING_SYNTHESIS })
    // The recon leads note comes with reconLeads only.
    expect(steered.prompts).not.toHaveProperty('leadsNote')
    expect(steered.pools.find(pool => pool.id === 'judge')).not.toHaveProperty('steering')
    expect(judge.map(task => task.research!.wave)).toEqual([0, 1, 2, 3])
    for (const task of judge) {
      expect(task.research).toMatchObject({ role: 'steering', buildsOn: 'none',
        steers: [{ pool: 'luna', lanes: 2 }, { pool: 'deepseek', lanes: 2 }] })
      expect(task.research).not.toHaveProperty('lens')
      expect(task.visibility).toBe('accepted-frontier')
    }
    // The other pools' work is the same as without steering.
    for (const pool of ['luna', 'deepseek']) expect(poolTasks(steered, pool)).toEqual(poolTasks(plain, pool))
    expect(definition({ steering: { repeatThreshold: 90, flatRunsToStop: 2, collectMinutes: 0, waitMinutes: 60 } }).steering)
      .toEqual({ poolId: 'judge', repeatThreshold: 90, flatRunsToStop: 2, collectMinutes: 0, waitMinutes: 60 })
    expect(() => validateReleasePackage(compile(manifest(), prompts))).not.toThrow()
  })

  it.each([
    [{ agents: 2 }, 'needs exactly one discovery agent'],
    [{ waves: 3 }, 'remove waves'],
    [{ lenses: false }, 'takes no lenses'],
    [{ waitFor: { pool: 'luna', waves: 1 } }, 'takes no waitFor and no pool may name it in waitFor'],
    [{ steering: { repeatThreshold: 40 } }, 'repeatThreshold must be a whole number from 50 to 100'],
    [{ steering: { collectMinutes: 500 } }, 'collectMinutes must be a whole number from 0 to 120'],
    [{ steering: { maxReplans: 3 } }, 'must be true or an object with repeatThreshold, flatRunsToStop, collectMinutes and waitMinutes'],
  ])('rejects a steering pool with %j', (settings, message) => {
    expect(() => definition(settings)).toThrow(message)
  })

  it('rejects a second steering pool, a lone steering pool and the reserved plan role', () => {
    const two = manifest()
    two.modelPools[1] = { ...two.modelPools[1], agents: 1, steering: true }
    expect(() => compile(two, prompts)).toThrow('only one model pool may steer')
    const alone = manifest()
    alone.modelPools = [alone.modelPools[0], { ...alone.modelPools[2], required: true }].map((pool: any, index: number) =>
      index === 0 ? { ...pool, agents: 0 } : pool)
    expect(() => compile(alone, prompts)).toThrow()
    const plan = manifest(null, { researchPlan: { first: [{ role: 'steering' }, { role: 'b' }], cycle: [[{ role: 'a' }, { role: 'b' }]] } })
    expect(() => compile(plan, prompts)).toThrow('is reserved for the steering pool')
  })

  it('refuses a sealed release whose judge tasks or texts were changed', () => {
    const tamper = (change: (body: ReturnType<typeof compile>) => void) => {
      const body = structuredClone(compile(manifest(), prompts))
      change(body)
      return () => validateReleasePackage(body)
    }
    const first = (body: ReturnType<typeof compile>) => discovery(body.definition).waves[0]!.tasks.find(task => task.modelPool === 'judge')!
    expect(tamper(body => { first(body).research = { ...first(body).research!, role: 'researcher' } })).toThrow('role "steering"')
    expect(tamper(body => { first(body).research = { ...first(body).research!, steers: [{ pool: 'luna', lanes: 2 }] } }))
      .toThrow('research.steers')
    expect(tamper(body => { delete (body.definition.prompts as unknown as Record<string, unknown>).steeringAssignment }))
      .toThrow('steeringAssignment')
    expect(tamper(body => { (body.definition.prompts as unknown as Record<string, unknown>).leadsNote = 'x {{FILE}} {{LEAD}}' }))
      .toThrow('leadsNote')
  })

  it('renders the judge prompt: lanes, repeat rates, stop rule, no stage or search text', () => {
    const artifacts = [steeringArtifact(judge[0]!, verdict(0)), steeringArtifact(judge[1]!, verdict(1))]
    const prompt = renderTaskPrompt({ definition: steered, task: judge[2]!, stageKind: 'discovery', visibleArtifacts: artifacts, deadline })
    expect(prompt).toContain('Task name: steering\nJudge run: 2 (after discovery wave 2)\nRole: steering')
    expect(prompt).toContain(`Previous steering file: ${documentPath(judge[1]!)}`)
    expect(prompt).toContain('Repeat rates so far: run 0 0% (4 new, 0 repeats); run 1 100% (4 new, 4 repeats)')
    expect(prompt).toContain('Discovery stops: after 3 runs in a row at or above 85%')
    expect(prompt).toContain('| luna | 1 |')
    expect(prompt).toContain('| deepseek | 1 |')
    expect(prompt).toMatch(/\| deepseek \| 1 \| .* \| 0 of 5 \| 5 \| variant \(run 1\) \|/)
    expect(prompt).toContain('at least 85% in this run')
    expect(prompt).toContain(`at most ${STEERING_BRIEF_MAX_CHARS} characters`)
    expect(prompt).toContain('"steering":{"newObservations":0,"repeats":0,"assignments":[{"pool":"...","lane":1')
    expect(prompt).toContain('ack3-coverage')
    expect(prompt).not.toContain('Lens for this task')
    expect(prompt).not.toContain('Stage instructions:')
    expect(renderTaskPrompt({ definition: definition({}, { stopOnSaturation: false }), task: judge[0]!, stageKind: 'discovery',
      visibleArtifacts: [], deadline })).toContain('Discovery stops: never: this audit runs all its waves')
  })

  it('puts the newest assignment of each lane, and the covered list, into that lane\'s prompt', () => {
    const lane = (pool: string, wave: number, number: number) => discovery(steered).waves[wave]!.tasks
      .find(task => task.modelPool === pool && poolLane(steered, task) === number)!
    const artifacts = [steeringArtifact(judge[0]!, verdict(0, { assignments: [
      { pool: 'deepseek', lane: 1, kind: 'gap', brief: 'Run 0 brief for deepseek 1.' },
      { pool: 'luna', lane: 2, kind: 'deepen', brief: 'Run 0 brief for luna 2: prove {{COVERED}} stays literal.' }] })),
    steeringArtifact(judge[1]!, verdict(1))]
    const render = (task: TaskDefinition) => renderTaskPrompt({ definition: steered, task, stageKind: 'discovery', visibleArtifacts: artifacts, deadline })
    const newest = render(lane('deepseek', 2, 1))
    expect(newest).toContain('Assignment for this wave (from the steering judge, run 1; variant: the same bug elsewhere): Run 1 brief: src/HelloVault.sol deposit.')
    expect(newest).toContain('Already covered; report these again only with a new root cause or a worse impact:\n- RC-1 src/HelloVault.sol withdraw')
    expect(newest).toContain(`The judge's full ledger: ${documentPath(judge[1]!)}`)
    // Run 1 did not assign luna lane 2: it keeps its run-0 assignment; the brief's text is never filled.
    expect(render(lane('luna', 2, 2))).toContain('(from the steering judge, run 0; deepen: prove a promising lead): Run 0 brief for luna 2: prove {{COVERED}} stays literal.')
    expect(render(lane('luna', 2, 1))).not.toContain('Assignment for this wave')
    // A release without steering never gets the block.
    const other = poolTasks(plain, 'deepseek')[4]!
    expect(renderTaskPrompt({ definition: plain, task: other, stageKind: 'discovery', visibleArtifacts: artifacts, deadline }))
      .not.toContain('Assignment for this wave')
    const synthesis = steered.stages.find(stage => stage.kind === 'synthesis')!.waves[0]!.tasks[0]!
    expect(renderTaskPrompt({ definition: steered, task: synthesis, stageKind: 'synthesis', visibleArtifacts: artifacts, deadline }))
      .toContain(`Steering ledger: ${documentPath(judge[1]!)} groups the discovery observations`)
  })

  it('checks the judge\'s hand-off: empty observations, known lanes, kinds, limits and one assignment per lane', async () => {
    const task = judge[1]!
    const submit = (steering: unknown, observations: unknown[] = []) => readSubmission(task, { [task.output.requiredFiles[0]!]: '# Steering\n',
      [SUBMISSION_PATH]: JSON.stringify({ complete: true, materialHighCriticalDelta: false, observations, leadChecks: [], steering }) }, [])
    const good = verdict(1)
    const accepted = await submit(good)
    expect(accepted.issues).toEqual([])
    expect(accepted.protocol.research).toMatchObject({ role: 'steering', observations: [], steering: good })
    const issues = async (steering: unknown, observations: unknown[] = []) => (await submit(steering, observations)).issues.join('\n')
    expect(await issues(good, [{ id: 'A1', statement: 's', conditions: [], consequence: 'c', evidence: ['e'] }]))
      .toContain('observations must be an empty list for the steering task')
    expect(await issues({ ...good, assignments: [{ ...good.assignments[0], pool: 'judge' }] })).toContain('must be a pool of the Lanes table (luna, deepseek)')
    expect(await issues({ ...good, assignments: [{ ...good.assignments[0], lane: 3 }] })).toContain('lane must be a lane of pool deepseek (1 to 2)')
    expect(await issues({ ...good, assignments: [{ ...good.assignments[0], kind: 'replan' }] })).toContain('kind must be one of gap, variant, deepen, method, continue')
    expect(await issues({ ...good, assignments: [{ ...good.assignments[0], brief: 'x'.repeat(STEERING_BRIEF_MAX_CHARS + 1) }] }))
      .toContain(`brief must be text of at most ${STEERING_BRIEF_MAX_CHARS} characters`)
    expect(await issues({ ...good, assignments: [good.assignments[0], good.assignments[0]] })).toContain('has more than one assignment')
    expect(await issues({ ...good, covered: Array(21).fill('x') })).toContain('covered must be a list of at most 20 items')
    expect(await issues({ ...good, covered: ['a\nb'] })).toContain('covered[0] must be one line')
    expect(await issues({ ...good, repeats: 5 })).toContain('repeats cannot be more than newObservations')
    expect(await issues(undefined)).toContain('submission.steering')
  })

  it('a judge with an advisor must ask it before it hands off (checked in the container)', async () => {
    const advisor = { model: 'claude-opus-5-5', credentialSource: 'CLAUDE_ADVISOR_OAUTH_TOKEN', maxUses: 1 }
    const advised = definition({ advisor })
    const task = poolTasks(advised, 'judge')[0]!
    expect(task.advisor).toBeDefined()
    expect(steeringAdvisorIssue(task, 0)).toContain('ask it once to review your assignments')
    expect(steeringAdvisorIssue(task, 1)).toBeUndefined()
    // Unknown count (the Worker's own checks) and tasks that are not the judge's: no issue.
    expect(steeringAdvisorIssue(task, undefined)).toBeUndefined()
    expect(steeringAdvisorIssue({ ...poolTasks(advised, 'deepseek')[0]!, advisor: task.advisor! }, 0)).toBeUndefined()
    const files = { [task.output.requiredFiles[0]!]: '# Steering\n', [SUBMISSION_PATH]: JSON.stringify({ complete: true,
      materialHighCriticalDelta: false, observations: [], leadChecks: [], steering: verdict(0) }) }
    const context = submitCheckContext(task, task.output.requiredFiles, [], undefined)
    expect(context.task.advisor).toEqual(task.advisor)
    const source = { lineCount: async () => 1, named: async () => [], topLevel: async () => true }
    expect((await checkSubmissionFiles(context, files, source, undefined, 0)).join('\n')).toContain('ask it once to review')
    expect(await checkSubmissionFiles(context, files, source, undefined, 1)).toEqual([])
    // Other tasks' contexts do not carry the advisor.
    const lane = poolTasks(compile({ ...manifest(null), modelPools: manifest(null).modelPools.map((pool: any) => ({ ...pool, advisor })) },
      prompts).definition, 'deepseek')[0]!
    expect(lane.advisor).toBeDefined()
    expect(submitCheckContext(lane, lane.output.requiredFiles, [], undefined).task).not.toHaveProperty('advisor')
  })

  async function scheduling() {
    const value = definition({ steering: { collectMinutes: 5, waitMinutes: 30 } })
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'steering-gate', new Date().toISOString())
    await runNextWave({ definition: value, machine, provider: new DeterministicAuditProvider(), artifactStore: new MemoryArtifactStore() })
    const t0 = Date.parse('2026-12-08T10:00:00.000Z')
    const minutes = (count: number) => t0 + count * 60_000
    const receipt = (poolId: string, wave: number, completedAt = t0) =>
      ({ stageId: 'discovery', waveId: `wave-${wave}`, poolId, completedAt: new Date(completedAt).toISOString() }) as WaveReceipt
    type Pool = { next: number; running?: boolean; finished?: readonly number[] }
    const at = (pools: Record<'luna' | 'deepseek' | 'judge', Pool>): RunState => ({
      ...machine.view(),
      waveReceipts: [...machine.view().waveReceipts, ...Object.entries(pools).flatMap(([poolId, pool]) =>
        Array.from({ length: pool.next }, (_, wave) => receipt(poolId, wave, pool.finished?.[wave])))],
      discoveryScheduler: { stageId: 'discovery', materialEpoch: 0,
        admissions: Object.entries(pools).filter(([, pool]) => pool.running === true)
          .map(([poolId, pool]) => ({ poolId, waveIndex: pool.next, taskIds: [] }) as unknown as DiscoverySchedulerState['admissions'][number]),
        pools: Object.entries(pools).map(([poolId, pool]) => ({ poolId, nextWaveIndex: pool.next, quietCohorts: 0, quietEpoch: 0, parked: false })) } })
    const allowed = (state: RunState, poolId: string, now: number) => discoveryAdmissionAllowed(value, state, poolId, [], now)
    return { value, t0, minutes, at, allowed }
  }

  describe('scheduling', () => {
    it('starts judge run K when a pool has finished wave K, waiting up to collectMinutes for pools still running it', async () => {
      const { t0, minutes, at, allowed } = await scheduling()
      expect(allowed(at({ luna: { next: 0, running: true }, deepseek: { next: 0, running: true }, judge: { next: 0 } }), 'judge', minutes(60))).toBe(false)
      const one = at({ luna: { next: 1 }, deepseek: { next: 0, running: true }, judge: { next: 0 } })
      expect(allowed(one, 'judge', minutes(4))).toBe(false)
      expect(allowed(one, 'judge', minutes(5))).toBe(true)
      expect(allowed(at({ luna: { next: 1 }, deepseek: { next: 1 }, judge: { next: 0 } }), 'judge', minutes(0))).toBe(true)
      // A pool behind wave K is not waited for: a later run judges its work.
      expect(allowed(at({ luna: { next: 3, finished: [t0, t0, t0] }, deepseek: { next: 1, running: true }, judge: { next: 2 } }), 'judge', minutes(0))).toBe(true)
    })

    it('holds a pool\'s next wave for the judge\'s run of the wave it finished, up to waitMinutes', async () => {
      const { value, minutes, at, allowed } = await scheduling()
      // Luna finished wave 0; the judge has not run it yet.
      const waiting = at({ luna: { next: 1 }, deepseek: { next: 1 }, judge: { next: 0, running: true } })
      expect(allowed(waiting, 'luna', minutes(10))).toBe(false)
      expect(allowed(waiting, 'luna', minutes(30))).toBe(true)
      // Run 0 done: luna goes on.
      expect(allowed(at({ luna: { next: 1 }, deepseek: { next: 1 }, judge: { next: 1 } }), 'luna', minutes(0))).toBe(true)
      // Wave 0 never waits; nor does a pool whose finished wave the judge does not run (its last).
      expect(allowed(at({ luna: { next: 0 }, deepseek: { next: 0 }, judge: { next: 0 } }), 'luna', minutes(0))).toBe(true)
      // An unavailable judge is not waited for.
      const state = at({ luna: { next: 1 }, deepseek: { next: 1 }, judge: { next: 0 } })
      expect(discoveryAdmissionAllowed(value, state, 'luna', [{ provider: 'p', effectiveFromWave: 0, reason: 'budget',
        sourceTaskId: 'x', poolId: 'judge', sealedAt: deadline }], minutes(0))).toBe(true)
    })
  })

  it('stops discovery after flatRunsToStop flat judge runs in a row, never with stopOnSaturation false', () => {
    const runs = (flags: readonly (number | undefined)[]) => flags.flatMap((repeats, run) => repeats === undefined ? []
      : [steeringArtifact(judge[run]!, verdict(run, { newObservations: 10, repeats }))])
    expect(steeringStop(steered, runs([0, 9, 9, 9]))).toEqual({ runs: [{ run: 1, newObservations: 10, repeats: 9 },
      { run: 2, newObservations: 10, repeats: 9 }, { run: 3, newObservations: 10, repeats: 9 }] })
    expect(steeringStop(steered, runs([0, 9, 8, 9]))).toBeUndefined()
    expect(steeringStop(steered, runs([0, 9, undefined, 9]))).toBeUndefined()
    expect(steeringStop({ ...steered, stopOnSaturation: false }, runs([0, 9, 9, 9]))).toBeUndefined()
    // No new observation counts as flat.
    expect(steeringStop({ ...steered, steering: { ...steered.steering!, flatRunsToStop: 1 } },
      [steeringArtifact(judge[0]!, verdict(0, { newObservations: 0, repeats: 0 }))])).toBeDefined()
  })

  it('runs a whole audit: lanes get the judge\'s assignments, and flat runs end discovery', async () => {
    const value = definition({ steering: { collectMinutes: 0 } })
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'steering-run')
    const provider = new DeterministicAuditProvider()
    const outcome = await runExperiment({ definition: value, machine, provider, artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy() })
    expect(outcome.state.status).toBe('completed')
    const judged = outcome.state.artifacts.filter(artifact => artifact.protocol.research?.role === 'steering')
    // Runs 1, 2 and 3 only repeat: discovery stops before wave 4.
    expect(judged.map(artifact => artifact.waveId)).toEqual(['wave-0', 'wave-1', 'wave-2', 'wave-3'])
    expect(outcome.state.stageEndReceipts.find(receipt => receipt.reason === 'steering-flat')).toBeDefined()
    expect(outcome.state.artifacts.some(artifact => artifact.waveId === 'wave-4' && artifact.stageId === 'discovery')).toBe(false)
    // Every lane's wave K+1 started after the judge's run K was accepted, and its prompt carried that run's brief.
    for (const wave of [1, 2, 3]) {
      const judgeReceipt = outcome.state.waveReceipts.find(receipt => receipt.poolId === 'judge' && receipt.waveId === `wave-${wave - 1}`)!
      for (const pool of ['luna', 'deepseek']) {
        const lanes = outcome.state.waveReceipts.find(receipt => receipt.poolId === pool && receipt.waveId === `wave-${wave}`)!
        expect(Date.parse(lanes.startedAt)).toBeGreaterThanOrEqual(Date.parse(judgeReceipt.completedAt))
        expect(lanes.inputArtifacts!.map(reference => reference.id)).toContain(judged[wave - 1]!.id)
      }
    }
    expect(outcome.state.discoveryScheduler?.pools.every(pool => !pool.parked) ?? true).toBe(true)
    await expect(restoreSelected(machine)).resolves.toBeDefined()
  })

  it('closes discovery as steering-flat once admitted work has finished', async () => {
    const value = definition()
    const machine = await createControlledMachine(value, 'd'.repeat(64), 'steering-close', new Date().toISOString())
    await runNextWave({ definition: value, machine, provider: new DeterministicAuditProvider(), artifactStore: new MemoryArtifactStore() })
    const artifacts = [0, 1, 2, 3].map(run => steeringArtifact(judge[run]!, verdict(run)))
    const state: RunState = { ...machine.view(), artifacts: [...machine.view().artifacts, ...artifacts],
      waveReceipts: [...machine.view().waveReceipts, ...artifacts.map(artifact => ({ stageId: 'discovery', waveId: artifact.waveId,
        poolId: 'judge', completedAt: deadline, artifactRefs: [{ id: artifact.id, contentDigest: artifact.contentDigest }] }) as unknown as WaveReceipt)],
      discoveryScheduler: { stageId: 'discovery', materialEpoch: 0, admissions: [], pools: ['luna', 'deepseek', 'judge'].map(poolId =>
        ({ poolId, nextWaveIndex: 4, quietCohorts: 0, quietEpoch: 0, parked: false })) } }
    expect(discoveryAdmissionAllowed(value, state, 'luna', [], Date.now())).toBe(false)
    expect(discoveryClosureDecision(value, state, [], Date.now())).toEqual({ reason: 'steering-flat', evidence: {
      repeatThreshold: 85, flatRunsToStop: 3, runs: [1, 2, 3].map(run => ({ run, newObservations: 4, repeats: 4 })) } })
  })

  it('limits the advisor to waves from fromWave and lanes up to lanes', () => {
    const advisor = { model: 'claude-opus-5-5', credentialSource: 'CLAUDE_ADVISOR_OAUTH_TOKEN', maxUses: 1, fromWave: 2, lanes: 1 }
    const value = compile({ ...manifest(null), modelPools: manifest(null).modelPools.map((pool: any) =>
      pool.id === 'deepseek' ? { ...pool, advisor } : pool) }, prompts)
    expect(() => validateReleasePackage(value)).not.toThrow()
    const advised = poolTasks(value.definition, 'deepseek').filter(task => task.advisor !== undefined)
      .map(task => [task.research!.wave, task.research!.researcher])
    expect(advised.length).toBeGreaterThan(0)
    for (const [wave, lane] of advised) expect(wave! >= 2 && lane! <= 1).toBe(true)
    expect(poolTasks(value.definition, 'deepseek').some(task => task.research!.wave >= 2 && task.research!.researcher === 1)).toBe(true)
    expect(() => compile({ ...manifest(null), modelPools: manifest(null).modelPools.map((pool: any) =>
      pool.id === 'deepseek' ? { ...pool, advisor: { ...advisor, lanes: 0 } } : pool) }, prompts)).toThrow('lanes must be a whole number from 1 to 64')
    const tampered = structuredClone(value)
    const first = discovery(tampered.definition).waves[0]!.tasks.find(task => task.modelPool === 'deepseek')!
    first.advisor = tampered.definition.pools.find(pool => pool.id === 'deepseek')!.advisor!
    expect(() => validateReleasePackage(tampered)).toThrow('does not preserve a configured model pool execution profile')
  })

  it('recon leads: recon writes recon/leads.md, and lanes take lead wave × all lanes + their lane until the judge assigns them', () => {
    const { nativeSearch: _off, ...searchable } = manifest()
    const value = compile({ ...searchable, stages: ['recon', ...searchable.stages], reconLeads: true }, prompts).definition
    expect(value.reconLeads).toBe(true)
    expect(value.prompts.leadsNote).toContain('{{LEAD}}')
    const recon = value.stages.find(stage => stage.kind === 'recon')!.waves[0]!.tasks[0]!
    expect(recon.output.requiredFiles).toContain(RECON_LEADS_FILE)
    expect(renderTaskPrompt({ definition: value, task: recon, stageKind: 'recon', visibleArtifacts: [], deadline }))
      .toContain('Also write /workspace/results/recon/leads.md')
    expect(renderTaskPrompt({ definition: value, task: recon, stageKind: 'recon', visibleArtifacts: [], deadline }))
      .toContain('the first leads should each name a different part')
    const reconRecord: ArtifactRecord = { id: 'recon/recon/x', stageId: 'recon', waveId: 'web-research', taskId: 'recon', status: 'accepted',
      actorId: 'r', model: recon.model, provider: 'p', promptDigest: 'a'.repeat(64), contentDigest: 'b'.repeat(64), uri: 'memory://recon',
      files: [...recon.output.requiredFiles], assertions: [], protocol: { recon: { researchQueries: ['q'] } },
      usage: { modelCalls: 1, inputTokens: 1, outputTokens: 1, costUsd: 0 } }
    const lane = (wave: number, number: number) => discovery(value).waves[wave]!.tasks
      .find(task => task.modelPool === 'luna' && poolLane(value, task) === number)!
    const render = (task: TaskDefinition, artifacts: readonly ArtifactRecord[] = [reconRecord]) =>
      renderTaskPrompt({ definition: value, task, stageKind: 'discovery', visibleArtifacts: artifacts, deadline })
    expect(render(lane(0, 1))).toContain(`Leads: /workspace/accepted/${RECON_LEADS_FILE} has a numbered list`)
    expect(render(lane(0, 2))).toContain('Take lead 2 (')
    // Lanes count across pools (luna 1-2, deepseek 3-4), and each wave moves on by all 4 lanes.
    const deepseekLane = discovery(value).waves[0]!.tasks.find(task => task.modelPool === 'deepseek' && poolLane(value, task) === 1)!
    expect(render(deepseekLane)).toContain('Take lead 3 (')
    expect(render(lane(1, 1))).toContain('Take lead 5 (')
    // Once the judge assigns the lane, the assignment replaces the recon lead.
    const assigned = render(lane(1, 1), [reconRecord, steeringArtifact(poolTasks(value, 'judge')[0]!, verdict(0, { assignments: [
      { pool: 'luna', lane: 1, kind: 'gap', brief: 'Luna lane 1 brief.' }] }))])
    expect(assigned).toContain('Luna lane 1 brief.')
    expect(assigned).not.toContain('Leads:')
    // Lanes keep their own A1-style IDs (round 10: the judge's RC- IDs led lanes to invent V-A1, R2-1, ...).
    expect(assigned).toContain('Number your own observations A1, A2, ... as usual')
    // With web search on, lanes get the search text and the judge does not.
    const judgeTask = discovery(value).waves[0]!.tasks.find(task => task.modelPool === 'judge')!
    expect(render(lane(0, 1), [])).toContain('web_search_exa')
    const judged = renderTaskPrompt({ definition: value, task: judgeTask, stageKind: 'discovery', visibleArtifacts: [reconRecord], deadline })
    expect(judged).not.toContain('web_search_exa')
    expect(judged).toContain(`Recon leads: /workspace/accepted/${RECON_LEADS_FILE}`)
    // The advisor review comes after the file is written and before the hand-off, so the file reflects it.
    expect(judged.indexOf('11. Write your steering file')).toBeGreaterThan(0)
    expect(judged.indexOf('12. If you have an advisor')).toBeGreaterThan(judged.indexOf('11. Write your steering file'))
    expect(judged.indexOf('13. In the hand-off')).toBeGreaterThan(judged.indexOf('12. If you have an advisor'))
    expect(() => compile({ ...searchable, reconLeads: true }, prompts)).toThrow('reconLeads requires the recon stage')
  })
})
