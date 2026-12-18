import type {
  ArtifactRecord, ExperimentDefinition, PromptCatalog, SteeringAssignment, SteeringPolicy, SteeringVerdict, TaskDefinition,
} from './contracts.js'
import {
  isSteeringTask, RECON_LEADS_FILE, RECON_LEADS_PATH, STEERING_BRIEF_MAX_CHARS, STEERING_COVERED_ITEM_MAX_CHARS,
  STEERING_COVERED_MAX_ITEMS, STEERING_ROLE,
} from './steering-check.js'

export {
  isSteeringTask, parseSteeringVerdict, RECON_LEADS_FILE, RECON_LEADS_PATH, STEERING_BRIEF_MAX_CHARS,
  STEERING_COVERED_ITEM_MAX_CHARS, STEERING_COVERED_MAX_ITEMS, STEERING_KINDS, STEERING_MAX_ASSIGNMENTS, STEERING_ROLE,
  steeringAdvisorIssue,
} from './steering-check.js'

// Steering: one discovery pool (modelPools[].steering) is a judge. After each discovery wave it keeps a root-cause
// ledger of the observations and writes every other lane's assignment for its next wave: a new area (gap), the same
// bug elsewhere (variant), a deeper look at a promising lead (deepen), another method (method) or more of the same
// (continue). The assignment text goes into the lane's prompt. Lanes wait for the judge's run of the wave they just
// finished (up to waitMinutes); the judge waits briefly (collectMinutes) for pools still running that wave, so pools
// that finish together are judged together. When the judge's repeat rate stays at or above the threshold for
// flatRunsToStop runs in a row, discovery stops (unless stopOnSaturation is false). With a judge, no pool parks on
// its own reports: the judge's repeat rate is the one stop signal.
// The judge's tasks are ordinary discovery research tasks with the reserved role "steering": they list no
// observations and never keep discovery open on their own. Releases without a steering pool seal none of this, so
// their digests and prompts are unchanged.

export const STEERING_DEFAULTS = { repeatThreshold: 85, flatRunsToStop: 3, collectMinutes: 5, waitMinutes: 30 } as const
export const STEERING_LIMITS = {
  repeatThreshold: { min: 50, max: 100 }, flatRunsToStop: { min: 1, max: 63 }, collectMinutes: { min: 0, max: 120 },
  waitMinutes: { min: 1, max: 720 },
} as const
const KIND_LABELS: Readonly<Record<SteeringAssignment['kind'], string>> = {
  gap: 'gap: a new area', variant: 'variant: the same bug elsewhere', deepen: 'deepen: prove a promising lead',
  method: 'method: another way to test', continue: 'continue your current assignment',
}

/** Short numbered steps with literal names, so smaller models can follow them. */
export const DEFAULT_STEERING_INSTRUCTIONS = [
  'Your job: steer the security researchers of the other pools by writing each lane\'s assignment for its next wave. '
    + 'Do not hunt for bugs yourself, and do not decide which findings are valid: synthesis and review do that later.',
  'Steps:',
  '1. If you have a previous steering file (named above), read it first: it holds the root-cause ledger, the covered '
    + 'list and the current assignments.',
  '2. Find the new observations: those in research-index-short.md whose IDs are not in your ledger yet. Open a write-up '
    + 'through research-index.md when you need its detail, including what that lane says it covered and left open.',
  '3. Ledger: map each new observation to a root cause already in the ledger ("repeat") or to a new one ("new"). The '
    + 'same code defect is the same root cause, whatever the symptom or wording. Keep the IDs of your previous file '
    + '(RC-1, RC-2, ...). Give each root cause a status as advice only: "confirmed" (a test or an exact code path shows '
    + 'it), "lead" (plausible, not shown) or "doubtful" (documented as intended, needs a trusted role, or no concrete '
    + 'path; documents that disagree are not "intended"). A status never removes an observation.',
  '4. Repeat rate: count the new observations and how many of them are repeats.',
  '5. Coverage: run `ack3-coverage`. It lists the target\'s files with how many accepted research documents name '
    + 'each; 0 means nobody has looked at that file. Use it with the lanes\' Covered lists, and keep to the audit scope.',
  '6. Write one assignment for each lane in the Lanes table that has waves left, of one kind: "gap" (in-scope code '
    + 'that nobody has covered yet, and the kind of failure to look for there), "variant" (a confirmed or likely root '
    + 'cause: look for the same mistake in other functions, files or modules), "deepen" (a promising lead, or two '
    + 'findings from different lanes that may combine: prove or refute it and find its worst impact, with a test when '
    + 'possible), "method" (another way to test an area: a fuzz or invariant test, a differential test against another '
    + 'implementation or the specification, or checking each documented claim against the code) or "continue" (the '
    + 'lane keeps its current assignment because its last wave made progress and left open leads).',
  '7. The mix: while much in-scope code has few or no mentions, give most lanes "gap"; later give more "variant" and '
    + '"deepen". At most a quarter of the lanes get "deepen". Never give two lanes the same area or root cause. Give '
    + '"deepen" and hard "variant" work to the strongest models in the Lanes table, and wide "gap" work to the others.',
  '8. Discovery is flat when the repeat rate was at least {{THRESHOLD}}% in this run and in the run before it (see '
    + '"Repeat rates so far"). Then do not send lanes back to the same places: give most of them "method" or "gap" '
    + 'assignments where the ledger does not reach.',
  '9. A brief says where to start (files or functions), what to look for and why (the root cause or gap it comes '
    + 'from), in at most {{BRIEF_MAX}} characters. Write briefs for DeepSeek and other chat-completions models as '
    + 'concrete steps; for Claude and GPT models, state the goal and let them choose how. A brief never claims that a '
    + 'bug exists.',
  '10. Covered list: up to {{COVERED_MAX}} one-line items (at most {{COVERED_ITEM_MAX}} characters each) that lanes '
    + 'should not report again: confirmed or likely root causes (ID, file and function) and areas checked with nothing '
    + 'found. Most important first.',
  '11. Write your steering file at the output path with these sections, in this order: "## Repeat rate" (this run: '
    + 'new observations, repeats, percent, flat yes or no), "## Root-cause ledger" (a table: ID, root cause, files, '
    + 'first run, observation IDs, status), "## Covered" (the covered list), "## Assignments" (the same as in the '
    + 'hand-off) and "## History" (one line per run: repeat rate, flat or not, what you changed and why).',
  '12. If you have an advisor (an "Advisor:" line below), ask it now, before you write the hand-off: attach your whole '
    + 'steering file (--file with the output path, from line 1 to its last line) and ask what it would change, add or '
    + 'drop in the assignments and the covered list. Update the file with what you keep, including its History line. '
    + 'ack3-submit refuses the hand-off until you have asked.',
  '13. In the hand-off, observations and leadChecks are empty lists, materialHighCriticalDelta is false, and "steering" '
    + 'holds newObservations, repeats, your assignments (pool and lane exactly as in the Lanes table, the same as in '
    + 'your file) and the covered list.',
].join('\n')
/** Shown to a discovery lane that has an assignment from the judge. */
export const DEFAULT_STEERING_ASSIGNMENT = 'Assignment for this wave (from the steering judge, run {{RUN}}; {{KIND}}): '
  + '{{BRIEF}}\nSpend most of your time on it. It is a guess about where to look, not a finding: check it against the '
  + 'code, and still record anything else you find. Number your own observations A1, A2, ... as usual: RC-... and other '
  + 'IDs belong to the judge and other tasks.\nAlready covered; report these again only with a new root cause or '
  + 'a worse impact:\n{{COVERED}}\nThe judge\'s full ledger: {{FILE}}'
/** Shown to a discovery lane before the judge has written its assignment, when recon wrote leads. */
export const DEFAULT_LEADS_NOTE = 'Leads: {{FILE}} has a numbered list of leads for all researchers (under "## Leads" '
  + 'when the file has that heading). Take lead {{LEAD}} (when the list is shorter, count on from lead 1 again) and '
  + 'spend most of your time on it. A lead is a guess about where to look, not a finding: check it against the code, '
  + 'and still record anything else you find.'
/** Shown to synthesis once a steering file exists. */
export const DEFAULT_STEERING_SYNTHESIS = 'Steering ledger: {{FILE}} groups the discovery observations into root causes '
  + '(RC-...). Use it as a map when you group observations, but read and disposition every observation yourself: its '
  + 'statuses are guesses and never a reason to refute.'
/** The recon step with reconLeads. */
export const DEFAULT_RECON_LEADS = 'Also write /workspace/results/recon/leads.md: a numbered list of 6 to 12 leads for '
  + 'the security researchers. Each lead names a part of the target (a file, contract, module or function) and a kind '
  + 'of failure from the bug classes, incidents or advisories you found that could apply to it, in one or two '
  + 'sentences. Spread them over the target: the first leads should each name a different part, so that researchers '
  + 'who take neighbouring leads do not start in the same function. Leads are places to look, not findings: never '
  + 'claim that the target has a bug.'

export const STEERING_INSTRUCTION_KEYS = ['steeringInstructions', 'steeringAssignment', 'steeringSynthesis'] as const
export const LEADS_INSTRUCTION_KEYS = ['leadsNote'] as const
export const RECON_LEADS_INSTRUCTION_KEYS = ['reconLeads'] as const
/** Every optional key this module seals; a prompt file may replace each one. */
export const STEERING_PROMPT_KEYS = [...STEERING_INSTRUCTION_KEYS, ...LEADS_INSTRUCTION_KEYS, ...RECON_LEADS_INSTRUCTION_KEYS] as const
/** The placeholders each sealed text must name. */
export const STEERING_PROMPT_PLACEHOLDERS: Readonly<Record<(typeof STEERING_PROMPT_KEYS)[number], readonly string[]>> = {
  steeringInstructions: ['THRESHOLD'], steeringAssignment: ['BRIEF', 'COVERED'], steeringSynthesis: ['FILE'],
  leadsNote: ['FILE', 'LEAD'], reconLeads: [],
}

/** The steering texts a release uses, with defaults; none of them in other releases (overrides are then ignored).
 * The leads note comes with recon leads; the judge's texts with a steering pool. */
export function sealSteeringInstructions(prompts: PromptCatalog, steering: boolean, reconLeads: boolean): PromptCatalog {
  const sealed: Record<string, string | undefined> = { ...prompts }
  const defaults: Record<(typeof STEERING_PROMPT_KEYS)[number], string> = {
    steeringInstructions: DEFAULT_STEERING_INSTRUCTIONS, steeringAssignment: DEFAULT_STEERING_ASSIGNMENT,
    steeringSynthesis: DEFAULT_STEERING_SYNTHESIS, leadsNote: DEFAULT_LEADS_NOTE, reconLeads: DEFAULT_RECON_LEADS,
  }
  const selected = (key: (typeof STEERING_PROMPT_KEYS)[number]) => key === 'leadsNote' || key === 'reconLeads' ? reconLeads : steering
  for (const key of STEERING_PROMPT_KEYS) {
    if (selected(key)) sealed[key] = prompts[key] ?? defaults[key]
    else delete sealed[key]
  }
  return sealed as unknown as PromptCatalog
}

export function isSteeringPool(definition: Pick<ExperimentDefinition, 'steering'>, poolId: string): boolean {
  return definition.steering?.poolId === poolId
}

export function isSteeringArtifact(artifact: Pick<ArtifactRecord, 'status' | 'protocol'>): boolean {
  return artifact.status === 'accepted' && artifact.protocol.research?.role === STEERING_ROLE
}

function waveNumber(waveId: string): number {
  const match = /^wave-(\d+)$/.exec(waveId)
  return match === null ? -1 : Number(match[1])
}

/** The steering document's path where accepted files are mounted (accepted-mounts.ts: acceptedEvidencePath). */
function documentPath(artifact: Pick<ArtifactRecord, 'taskId' | 'files'>): string | undefined {
  const document = artifact.files.find(path => /^waves\/wave-\d+\/research-\d+\.md$/.test(path))
  return document === undefined ? undefined : `/workspace/accepted/by-task/${artifact.taskId.toLowerCase()}/${document}`
}

/** A run's repeat rate in whole percent; a run with no new observation counts as all repeats. */
export function repeatPercent(verdict: Pick<SteeringVerdict, 'newObservations' | 'repeats'>): number {
  return verdict.newObservations === 0 ? 100 : Math.round(100 * verdict.repeats / verdict.newObservations)
}

export interface SteeringRun { run: number; path: string; verdict: SteeringVerdict }

/** Accepted judge runs with a verdict, oldest first; only runs before `beforeRun` when it is given. */
export function steeringRuns(artifacts: readonly ArtifactRecord[], beforeRun = Number.POSITIVE_INFINITY): readonly SteeringRun[] {
  return artifacts.filter(isSteeringArtifact).flatMap(artifact => {
    const path = documentPath(artifact)
    const run = waveNumber(artifact.waveId)
    const verdict = artifact.protocol.research!.steering
    return path === undefined || verdict === undefined || run < 0 || run >= beforeRun ? [] : [{ run, path, verdict }]
  }).toSorted((left, right) => left.run - right.run)
}

/** Discovery is flat for good: the last flatRunsToStop judge runs, in a row, reached the repeat threshold. Never with
 * stopOnSaturation false. Decided from accepted judge runs only, so live and historical checks agree. */
export function steeringStop(definition: Pick<ExperimentDefinition, 'steering' | 'stopOnSaturation'>,
  artifacts: readonly ArtifactRecord[]): { runs: readonly { run: number; newObservations: number; repeats: number }[] } | undefined {
  const policy = definition.steering
  if (policy === undefined || definition.stopOnSaturation === false) return undefined
  const runs = steeringRuns(artifacts)
  const last = runs.slice(-policy.flatRunsToStop)
  if (last.length < policy.flatRunsToStop || last.some(run => repeatPercent(run.verdict) < policy.repeatThreshold)) return undefined
  // Runs in a row: a missing (failed) run between them breaks the sequence.
  if (last.some((run, index) => index > 0 && run.run !== last[index - 1]!.run + 1)) return undefined
  return { runs: last.map(run => ({ run: run.run, newObservations: run.verdict.newObservations, repeats: run.verdict.repeats })) }
}

/** Single-pass {{NAME}} filling: model-written values never fill a later placeholder. */
function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match)
}

/** A discovery task's lane in its pool, 1 to the pool's agents: its rank among the pool's tasks of the same wave.
 * (Lane numbers rotate when a pool has fewer agents than the stage has lanes; this number does not.) */
export function poolLane(definition: Pick<ExperimentDefinition, 'stages'>, task: Pick<TaskDefinition, 'id' | 'modelPool'>): number | undefined {
  const discovery = definition.stages.find(stage => stage.kind === 'discovery')
  const wave = discovery?.waves.find(value => value.tasks.some(candidate => candidate.id === task.id))
  if (wave === undefined || task.modelPool === undefined) return undefined
  const lanes = wave.tasks.filter(candidate => candidate.modelPool === task.modelPool && candidate.research !== undefined)
    .map(candidate => candidate.research!.researcher).toSorted((left, right) => left - right)
  const own = wave.tasks.find(candidate => candidate.id === task.id)!.research?.researcher
  const index = own === undefined ? -1 : lanes.indexOf(own)
  return index < 0 ? undefined : index + 1
}

/** The other discovery pools, as the judge's hand-off names them: lanes (agents), waves and model. */
export function steeredLanes(definition: Pick<ExperimentDefinition, 'steering' | 'stages'>):
  readonly { pool: string; lanes: number; waves: number; model: string; providerClass: TaskDefinition['providerClass'] }[] {
  const discovery = definition.stages.find(stage => stage.kind === 'discovery')
  const pools = new Map<string, { pool: string; lanes: number; waves: number; model: string; providerClass: TaskDefinition['providerClass'] }>()
  for (const [waveIndex, wave] of (discovery?.waves ?? []).entries()) {
    const counts = new Map<string, number>()
    for (const task of wave.tasks) {
      if (task.promptKind !== 'research' || task.research === undefined || isSteeringTask(task) || task.modelPool === undefined
        || task.modelPool === definition.steering?.poolId) continue
      counts.set(task.modelPool, (counts.get(task.modelPool) ?? 0) + 1)
      const pool = pools.get(task.modelPool) ?? { pool: task.modelPool, lanes: 0, waves: 0, model: task.model, providerClass: task.providerClass }
      pools.set(task.modelPool, { ...pool, waves: Math.max(pool.waves, waveIndex + 1) })
    }
    for (const [pool, count] of counts) pools.set(pool, { ...pools.get(pool)!, lanes: Math.max(pools.get(pool)!.lanes, count) })
  }
  return [...pools.values()]
}

/** A lane's newest assignment: from the newest judge run that assigned this lane. */
function laneAssignment(runs: readonly SteeringRun[], pool: string, lane: number):
  { run: SteeringRun; assignment: SteeringAssignment } | undefined {
  for (const run of runs.toReversed()) {
    const assignment = run.verdict.assignments.find(value => value.pool === pool && value.lane === lane)
    if (assignment !== undefined) return { run, assignment }
  }
  return undefined
}

/** The recon leads file, when recon wrote one. */
function reconLeadsFile(definition: Pick<ExperimentDefinition, 'reconLeads'>, artifacts: readonly ArtifactRecord[]): string | undefined {
  return definition.reconLeads === true && artifacts.some(artifact => artifact.status === 'accepted'
    && artifact.protocol.recon !== undefined && artifact.files.includes(RECON_LEADS_FILE)) ? RECON_LEADS_PATH : undefined
}

/** A discovery lane's assignment block: the judge's newest assignment for it, else its recon lead; empty without
 * either (and in releases without steering or recon leads). */
export function assignmentInstruction(definition: ExperimentDefinition, task: TaskDefinition, artifacts: readonly ArtifactRecord[]): string {
  if (task.research === undefined || isSteeringTask(task)) return ''
  const text = definition.prompts.steeringAssignment
  const seat = poolLane(definition, task)
  const lane = task.modelPool === undefined || seat === undefined ? undefined : laneAssignment(steeringRuns(artifacts), task.modelPool, seat)
  if (text !== undefined && lane !== undefined) {
    const covered = lane.run.verdict.covered
    return `\n\n${fill(text, { RUN: String(lane.run.run), KIND: KIND_LABELS[lane.assignment.kind], BRIEF: lane.assignment.brief,
      COVERED: covered.length === 0 ? '- nothing yet' : covered.map(item => `- ${item}`).join('\n'), FILE: lane.run.path })}`
  }
  const note = definition.prompts.leadsNote
  const file = reconLeadsFile(definition, artifacts)
  if (note === undefined || file === undefined) return ''
  // Lanes are numbered across all pools (pool order, then lane), and the lead moves on by the total each wave, so no
  // two lanes of one wave share a lead and no lane takes lead 1 every wave (the leads note wraps round a short list).
  const pools = steeredLanes(definition)
  const index = pools.findIndex(pool => pool.pool === task.modelPool)
  const total = Math.max(1, pools.reduce((sum, pool) => sum + pool.lanes, 0))
  const offset = pools.slice(0, Math.max(0, index)).reduce((sum, pool) => sum + pool.lanes, 0)
  const lead = task.research.wave * total + offset + (seat ?? task.research.researcher)
  return `\n\n${fill(note, { FILE: file, LEAD: String(lead) })}`
}

/** The judge's prompt body, in place of the research body. */
export function steeringPrompt(definition: ExperimentDefinition, task: TaskDefinition, artifacts: readonly ArtifactRecord[],
  paths: { researchIndex: string; researchIndexShort: string }): string {
  const policy = definition.steering
  const assignment = task.research
  if (policy === undefined || assignment === undefined) throw new TypeError(`steering task ${task.id} has no steering policy`)
  const runs = steeringRuns(artifacts, assignment.wave)
  const previous = runs.at(-1)
  const recon = previous === undefined ? reconLeadsFile(definition, artifacts) : undefined
  const rates = runs.length === 0 ? 'none yet' : runs.map(run => `run ${run.run} ${repeatPercent(run.verdict)}% `
    + `(${run.verdict.newObservations} new, ${run.verdict.repeats} repeats)`).join('; ')
  const stop = definition.stopOnSaturation === false ? 'never: this audit runs all its waves'
    : `after ${policy.flatRunsToStop} runs in a row at or above ${policy.repeatThreshold}%`
  // Each lane's accepted waves, from the frozen inputs.
  const discovery = definition.stages.find(stage => stage.kind === 'discovery')
  const byTask = new Map((discovery?.waves ?? []).flatMap(wave => wave.tasks).map(value => [value.id, value]))
  const accepted = new Map<string, number>()
  for (const artifact of artifacts) {
    const lane = byTask.get(artifact.taskId)
    const seat = lane === undefined ? undefined : poolLane(definition, lane)
    if (artifact.status !== 'accepted' || lane?.research === undefined || isSteeringTask(lane) || seat === undefined) continue
    const key = `${lane.modelPool}/${seat}`
    accepted.set(key, (accepted.get(key) ?? 0) + 1)
  }
  const rows = steeredLanes(definition).flatMap(pool => Array.from({ length: pool.lanes }, (_, index) => {
    const lane = index + 1
    const done = accepted.get(`${pool.pool}/${lane}`) ?? 0
    const current = laneAssignment(runs, pool.pool, lane)
    return `| ${pool.pool} | ${lane} | ${pool.model} (${pool.providerClass === 'additive' ? 'chat-completions' : 'Claude or GPT'}) `
      + `| ${done} of ${pool.waves} | ${Math.max(0, pool.waves - done)} | ${current === undefined ? 'none'
        : `${current.assignment.kind} (run ${current.run.run})`} |`
  }))
  return `Task name: steering
Judge run: ${assignment.wave} (after discovery wave ${assignment.wave})
Role: steering
Accepted research: ${paths.researchIndex}
Accepted observations, one line each: ${paths.researchIndexShort}
Previous steering file: ${previous?.path ?? 'none'}${recon === undefined ? '' : `\nRecon leads: ${recon}`}
Repeat rates so far: ${rates}
Discovery stops: ${stop}
Output path: /workspace/results/waves/wave-${assignment.wave}/research-${assignment.researcher}.md

Lanes (waves accepted so far, waves left, current assignment):
| pool | lane | model | waves accepted | waves left | current |
|---|---|---|---|---|---|
${rows.join('\n')}

Objective: ${definition.policy.outcome}
Target: /workspace/source

${fill(definition.prompts.steeringInstructions ?? DEFAULT_STEERING_INSTRUCTIONS, {
    THRESHOLD: String(policy.repeatThreshold), BRIEF_MAX: String(STEERING_BRIEF_MAX_CHARS),
    COVERED_MAX: String(STEERING_COVERED_MAX_ITEMS), COVERED_ITEM_MAX: String(STEERING_COVERED_ITEM_MAX_CHARS) })}`
}

/** The synthesis line naming the newest steering file; empty without one. */
export function steeringSynthesisInstruction(definition: ExperimentDefinition, artifacts: readonly ArtifactRecord[]): string {
  const text = definition.prompts.steeringSynthesis
  const newest = artifacts.filter(isSteeringArtifact).flatMap(artifact => {
    const path = documentPath(artifact)
    return path === undefined ? [] : [{ run: waveNumber(artifact.waveId), path }]
  }).toSorted((left, right) => left.run - right.run).at(-1)?.path
  return text === undefined || newest === undefined ? '' : `\n\n${fill(text, { FILE: newest })}`
}
