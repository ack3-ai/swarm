import { AUDIT_STAGES } from '../contracts.js'
import { DEFAULT_FORCE_SEARCH_STAGES } from '../native-research.js'
import {
  AUDIT_SCOPE_MAX_BYTES, DEFAULT_INSTRUCTIONS, DEFAULT_LENS_INTRO, DEFAULT_POC_CAPTURE, DEFAULT_POC_REVIEW, DEFAULT_RESEARCH_DELTA, DEFAULT_SCOPE_REMINDER,
  DEFAULT_REPORT_SEVERITY, DEFAULT_HANDOFF_PREFILLED, DEFAULT_COVERAGE_GAP_HUNTER, DEFAULT_TIME_BUDGET, RESEARCH_TIME_BUDGET_LIMITS,
  DEFAULT_ADVISOR, DEFAULT_ADVISOR_SYSTEM, DEFAULT_VERIFICATION_DEPTH,
  DEFAULT_SEVERITY_FACTS, DEFAULT_COMPUTED_SEVERITY_REPORT, DEFAULT_SCOPE_RULES, DEFAULT_SEARCH_FOLLOW_UP, DEFAULT_SUBMIT_CHECK, DEFAULT_VERIFICATION_WITH_POCS, SCRATCH_CAPTURE,
  promptFileInstructions, validateStagePrompts, validateStages,
} from './system-prompts.js'
import type {
  AdvisorPolicy, AuditStageKind, StagePrompts, ExperimentDefinition, ModelBackend, ModelConnection, ModelPool, SteeringPolicy,
  ProviderClass, ReasoningEffort, ReleasePackageBody, ResearchAssignment, StageDefinition,
  SubagentPolicy, SubagentStage, TaskDefinition, WaveDefinition,
} from '../contracts.js'
import { deepClone } from '../canonical.js'
import { assertBuildSnapshotPlan, resolveContainerSize } from '../container-resource-diagnostics.js'
import { BUILD_SNAPSHOT_LIMITS, type BuildSnapshotPlan } from '../contracts.js'
import { advisorAppliesToResearch, advisorPolicyIssue, validClaudeAccounts, validCodexAccessProgram } from '../../container/reasoning-config.mjs'
import { researchPoolNamespace, scheduleResearchPoolLanes } from '../research-scheduler.js'
import { CLAUDE_FALLBACK_RULE, validateReleasePackage } from '../validation.js'
import { requiresSubmission, SUBMISSION_PATH } from '../submission.js'
import { RECON_FILES, RECON_SCHEMA, RECON_SEARCH_REQUIRED, sealReconInstructions } from '../recon.js'
import { sealPoolPrompts } from '../pool-prompts.js'
import { dealLenses, promptFileLenses, withoutLenses } from '../lenses.js'
import { RECON_LEADS_FILE, sealSteeringInstructions, STEERING_DEFAULTS, STEERING_LIMITS, STEERING_ROLE } from '../steering.js'

interface ScheduledResearchRole {
  role: string; buildsOn: 'none' | `previous-wave/research-${number}`
  /** A lane that builds on a previous wave and still takes a lens this wave (lanes that build on nothing always take one). */
  lens?: true
}
interface ResolvedProfile {
  credentialSource?: string; fallbackCredentialSources?: readonly string[]; advisor?: AdvisorPolicy
  providerClass: ProviderClass; backend?: ModelBackend; provider?: string; connection?: ModelConnection
  pool?: string; model: string; cyberAccessProgram?: ModelPool['cyberAccessProgram']; reasoning: ReasoningEffort; thinking?: ModelPool['thinking']; subagents?: SubagentPolicy
  optional: boolean; workspaceMode: TaskDefinition['workspaceMode']
}
/** `waves` is how many discovery waves the pool runs, from wave 0. `steering`: the pool judges the waves (steering.ts). */
interface ResolvedResearchPool { id: string; taskIdPrefix: string; workspaceKeyPrefix: string; agents: number; waves: number; profile: ResolvedProfile
  steering?: true }
interface ResearchWavesTemplate {
  count: number; logicalRole: string; outputSchema: string
  outputPattern: 'waves/wave-{wave}/research-{researcher}.md'; scratchPattern: '/workspace/source/test/swarm/lane-{researcher}'
  minSuccessfulTasks: number; minDistinctActors: number
  /** Present only with keepPocs. */
  scratchCapture?: typeof SCRATCH_CAPTURE
  schedule: { first: readonly ScheduledResearchRole[]; cycle: readonly (readonly ScheduledResearchRole[])[] }
}
interface TemplatedDiscoveryStage { id: string; kind: 'discovery'; objective: string; wavesTemplate: ResearchWavesTemplate }
type ManifestModelPool = Omit<ModelPool, 'advisor'> & { advisor?: Partial<AdvisorPolicy>; reasoningEffort: ReasoningEffort; subagents: NonNullable<ModelPool['subagents']>; promptFile?: string
  lenses?: boolean; lensWaves?: number; waves?: number; waitFor?: { pool: string; waves: number; afterWave?: number }
  /** This pool steers the others (steering.ts): true for the defaults, or some of the settings. */
  steering?: true | Partial<Omit<SteeringPolicy, 'poolId'>> }
interface AuditManifestV2 {
  configVersion: 2; kind: 'ack3-audit'; method: 'security-audit-v1'; id: string; objective: string
  stages: readonly AuditStageKind[]; promptFile: string; scopeFile?: string; keepPocs?: boolean; submitCheck?: boolean
  /** Recon also writes recon/leads.md, the first leads for discovery lanes (needs the recon stage). */
  reconLeads?: boolean
  /** "blind" (default): the coverage task sees no earlier work. "gap-hunter": it reads synthesis's candidates, coverage
   * and open questions, and hunts for what discovery missed. */
  coverageMode?: 'blind' | 'gap-hunter'
  stageModelPools: Partial<Record<Exclude<AuditStageKind, 'discovery'>, string | readonly string[]>>
  modelPools: readonly ManifestModelPool[]; maxDiscoveryWaves: number; stopOnSaturation?: boolean; saturationCounts?: 'high-critical' | 'any-severity'; waveZeroBarrier?: boolean
  /** "close" (default): discovery closes itself at a wave, time or budget limit. "hold": it waits for the operator. */
  discoveryLimitAction?: 'close' | 'hold'
  /** Optional soft time budget per research attempt, in minutes. */
  researchTimeBudgetMinutes?: number
  negativeReviewTimeBudgetMinutes?: number
  /** Optional: the verifier's soft time budget and how many top references it tests first. */
  verificationTimeBudgetMinutes?: number
  verificationTopReferences?: number
  /** Optional: the verifier answers fact questions and a fixed table sets each report item's severity. */
  computedSeverity?: boolean
  researchPlan?: { first: readonly Partial<ScheduledResearchRole>[]; cycle: readonly (readonly Partial<ScheduledResearchRole>[])[] }
  forceSearch?: boolean; forceSearchStages?: readonly AuditStageKind[]; forceSearchWaves?: number
  searchLimits?: { searches: number; fetches?: number }
  nativeSearch?: false | { searchConnection?: import('../contracts.js').NativeSearchConnection }
  target: Pick<ExperimentDefinition['target'], 'repository' | 'commit' | 'tree'> & {
    environment?: 'disposable-non-production'; runtime?: ExperimentDefinition['target']['runtime']
  }
  environment?: Omit<ExperimentDefinition['target']['runtime'], 'buildRequired' | 'container' | 'buildSnapshot'> & { image: string; buildRequired?: boolean
    container?: { memoryMiB: number; vcpu?: number; diskMB?: number }
    buildSnapshot?: { commands: readonly string[]; timeoutMinutes?: number } }
  limits: Omit<ExperimentDefinition['limits'], 'maxWallTimeMs' | 'phaseMinutes'> & { maxDiscoveryRuntimeMs: number }
}

const roles = [
  {
    "id": "lead",
    "description": "Schedule concurrent waves, route paths and direct peer requests, monitor phase and spend budgets, and avoid target review, threat-model authorship, reproduction, or report drafting.",
    "seats": 1,
    "toolset": "coordination"
  },
  {
    "id": "security-researcher",
    "description": "Search the whole target for security issues and record each observation with its evidence.",
    "seats": 5,
    "toolset": "security-testing"
  },
  {
    "id": "verifier",
    "description": "Independently challenge and attempt potential High/Critical candidates in small checkpointed batches, without accepting findings or assigning final severity.",
    "seats": 1,
    "toolset": "independent-verification"
  }
] as const
const outputs = {
  "recon": { "requiredFiles": RECON_FILES, "schema": RECON_SCHEMA },
  "preflight": {
    "requiredFiles": [
      "preflight.json"
    ],
    "schema": "ack3.preflight.v2"
  },
  "synthesis": {
    "requiredFiles": [
      "threat-model.md",
      "coverage.md",
      "candidates.md",
      "frontier.md",
      "observation-ledger.md"
    ],
    "schema": "ack3.synthesis.policy-v2"
  },
  "coverage-challenge": {
    "requiredFiles": [
      "coverage-challenge.md"
    ],
    "requiredSections": [
      "## Independent coverage",
      "## Observation ledger",
      "## Candidate supplement"
    ],
    "schema": "ack3.coverage-challenge.policy-v2"
  },
  "coverage-union": {
    "requiredFiles": [
      "coverage-challenge.md"
    ],
    "schema": "ack3.coverage-union.policy-v2"
  },
  "negative-review": {
    "requiredFiles": [
      "negative-disposition-review.md"
    ],
    "schema": "ack3.negative-review.policy-v3"
  },
  "review-union": {
    "requiredFiles": [
      "negative-disposition-review-union.json"
    ],
    "schema": "ack3.negative-review-union.policy-v2"
  },
  "verification": {
    "requiredFiles": [
      "verification.md"
    ],
    "schema": "ack3.verification.policy-v4"
  },
  "reporting": {
    "requiredFiles": [
      "finding-draft.md"
    ],
    "schema": "ack3.finding.policy-v4"
  }
} as const
function object(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} must be an object`)
}

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`)
}

function validateSubagentPolicy(value: unknown, name: string): asserts value is SubagentPolicy {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`)
  }
  const policy = value as Record<string, unknown>
  if (policy.mode === 'disabled' && Object.keys(policy).length === 1) return
  if (policy.mode === 'native' && Object.keys(policy).length === 2) {
    positiveInteger(policy.maxConcurrent as number, `${name}.maxConcurrent`)
    if ((policy.maxConcurrent as number) <= 8) return
  }
  throw new TypeError(`${name} must be disabled or native with maxConcurrent from 1 to 8`)
}

function researchPath(pattern: string, wave: number, researcher: number): string {
  return pattern.replaceAll('{wave}', String(wave)).replaceAll('{researcher}', String(researcher))
}

function assignment(input: ScheduledResearchRole, wave: number, researcher: number,
  scratchCapture?: typeof SCRATCH_CAPTURE): ResearchAssignment {
  const previous = input.buildsOn.match(/^previous-wave\/research-([1-9]\d*)$/)?.[1]
  if (input.buildsOn !== 'none' && previous === undefined) throw new TypeError(`invalid buildsOn schedule for wave ${wave}`)
  if (wave === 0 && input.buildsOn !== 'none') throw new TypeError('wave zero cannot build on a previous wave')
  return {
    wave,
    researcher,
    role: input.role,
    buildsOn: previous === undefined ? 'none' : `wave-${wave - 1}/research-${previous}`,
    laneScratchPath: `/workspace/source/test/swarm/lane-${researcher}`,
    ...(scratchCapture === undefined ? {} : { scratchCapture: { ...scratchCapture } }),
  }
}

// The research plan gives each lane a label and, after wave zero, optionally the
// previous-wave lane whose accepted research it receives as peer evidence.
// Without a plan every lane researches independently in every wave.
function researchSchedule(plan: AuditManifestV2['researchPlan'], researchers: number): ResearchWavesTemplate['schedule'] {
  positiveInteger(researchers, 'research lane count')
  if (plan === undefined) {
    const independent = Array.from({ length: researchers }, (): ScheduledResearchRole => ({ role: 'researcher', buildsOn: 'none' }))
    return { first: independent, cycle: [independent] }
  }
  const lanes = (row: unknown, path: string, firstWave: boolean): ScheduledResearchRole[] => {
    if (!Array.isArray(row) || row.length !== researchers) {
      throw new TypeError(`${path} must have one entry per research lane (${researchers})`)
    }
    return row.map((entry: unknown, index) => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some(key => key !== 'role' && key !== 'buildsOn' && key !== 'lens')) {
        throw new TypeError(`${path}[${index}] must contain only role, buildsOn and lens`)
      }
      const { role, buildsOn = 'none', lens } = entry as { role?: unknown, buildsOn?: unknown, lens?: unknown }
      const peer = typeof buildsOn === 'string' ? /^previous-wave\/research-([1-9]\d*)$/.exec(buildsOn)?.[1] : undefined
      if (typeof role !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(role)) throw new TypeError(`${path}[${index}].role is invalid`)
      if (role === STEERING_ROLE) throw new TypeError(`${path}[${index}].role "${STEERING_ROLE}" is reserved for the steering pool`)
      if (buildsOn !== 'none' && (firstWave || peer === undefined || Number(peer) > researchers)) {
        throw new TypeError(`${path}[${index}].buildsOn must be none or previous-wave/research-N for an existing lane`)
      }
      if (lens !== undefined && lens !== true) throw new TypeError(`${path}[${index}].lens must be true when set`)
      return { role, buildsOn: buildsOn as ScheduledResearchRole['buildsOn'], ...(lens === true ? { lens } : {}) }
    })
  }
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)
    || Object.keys(plan).some(key => key !== 'first' && key !== 'cycle')) {
    throw new TypeError('researchPlan must contain only first and cycle')
  }
  if (!Array.isArray(plan.cycle) || plan.cycle.length === 0 || plan.cycle.length > 64) {
    throw new TypeError('researchPlan.cycle must list 1 to 64 waves')
  }
  return {
    first: lanes(plan.first, 'researchPlan.first', true),
    cycle: plan.cycle.map((row, index) => lanes(row, `researchPlan.cycle[${index}]`, false)),
  }
}

function retryPolicyFor(providerClass: ProviderClass, promptKind: TaskDefinition['promptKind']): TaskDefinition['retryPolicy'] {
  if (providerClass === 'deterministic') return 'none'
  if (promptKind === 'research') {
    return providerClass === 'core' ? 'redirect-then-fresh-replacement' : 'fresh-repair'
  }
  if (providerClass === 'additive') return 'fresh-repair'
  if (providerClass === 'core' && (
    promptKind === 'recon'
    || promptKind === 'synthesis'
    || promptKind === 'coverage-challenge'
    || promptKind === 'negative-review'
    || promptKind === 'verification'
    || promptKind === 'reporting'
  )) {
    return 'same-session-repair'
  }
  return 'none'
}

function researchTask(input: {
  wave: number
  researcher: number
  pool: ResolvedResearchPool
  template: ResearchWavesTemplate
  schedule: ScheduledResearchRole
  objective: string
  reconNotes: boolean
  /** The steering pool's tasks: the other pools and their lanes, which the judge assigns. */
  steers?: readonly { pool: string; lanes: number }[]
}): TaskDefinition {
  const { wave, researcher, pool, template } = input
  const { profile } = pool
  if (template.outputPattern !== 'waves/wave-{wave}/research-{researcher}.md'
    || template.scratchPattern !== '/workspace/source/test/swarm/lane-{researcher}') {
    throw new TypeError('unsupported research path template')
  }
  return {
    id: `${pool.taskIdPrefix}-wave-${wave}-research-${researcher}`,
    logicalRole: template.logicalRole,
    objective: input.objective,
    providerClass: profile.providerClass,
    ...(profile.credentialSource === undefined ? {} : { credentialSource: profile.credentialSource }),
    ...(profile.fallbackCredentialSources === undefined ? {} : { fallbackCredentialSources: profile.fallbackCredentialSources }),
    // fromWave and lanes leave the advisor off the other research tasks.
    ...(profile.advisor === undefined || !advisorAppliesToResearch(profile.advisor, wave, researcher) ? {} : { advisor: profile.advisor }),
    ...(profile.backend === undefined ? {} : { backend: profile.backend }),
    ...(profile.provider === undefined ? {} : { provider: profile.provider }),
    ...(profile.connection === undefined ? {} : { connection: profile.connection }),
    ...(profile.pool === undefined ? {} : { modelPool: profile.pool }),
    model: profile.model,
    ...(profile.cyberAccessProgram === undefined ? {} : { cyberAccessProgram: profile.cyberAccessProgram }),
    reasoning: profile.reasoning,
    ...(profile.thinking === undefined ? {} : { thinking: profile.thinking }),
    ...(profile.subagents === undefined ? {} : { subagents: profile.subagents }),
    promptKind: 'research',
    // Wave zero sees only the recon notes, when the release has them. The steering task always reads the wave it judges.
    visibility: wave === 0 && !input.reconNotes && pool.steering !== true ? 'none' : 'accepted-frontier',
    workspaceMode: 'continuation',
    workspaceKey: `${pool.workspaceKeyPrefix}-${researcher}`,
    output: {
      schema: template.outputSchema,
      requiredFiles: [researchPath(template.outputPattern, wave, researcher), SUBMISSION_PATH],
      requiredSections: [],
    },
    // The steering task has its reserved role and builds on no lane.
    research: { ...assignment(pool.steering === true ? { role: STEERING_ROLE, buildsOn: 'none' } : input.schedule, wave, researcher,
      template.scratchCapture), ...(pool.steering === true && input.steers !== undefined ? { steers: input.steers } : {}) },
    optional: profile.optional,
    retryPolicy: retryPolicyFor(profile.providerClass, 'research'),
  }
}

function compileResearchStage(
  stage: TemplatedDiscoveryStage,
  objective: string,
  researchPools: readonly ResolvedResearchPool[],
  reconNotes = false,
  lenses?: { ids: readonly string[]; pools: ReadonlyMap<string, number> },
): StageDefinition {
  const template = stage.wavesTemplate
  positiveInteger(template.count, 'discovery wave count')
  if (researchPools.length === 0) throw new TypeError('discovery requires at least one research pool')
  if (researchPools.some(pool => !Number.isSafeInteger(pool.waves) || pool.waves < 1 || pool.waves > template.count)
    || !researchPools.some(pool => pool.waves === template.count)) {
    throw new TypeError('discovery wave count must be the largest pool wave count')
  }
  const laneCount = Math.max(...researchPools.map(pool => pool.agents))
  if (template.schedule.first.length !== laneCount || template.schedule.cycle.length === 0
    || template.schedule.cycle.some(row => row.length !== laneCount)) {
    throw new TypeError('research role schedule does not match the core lane count')
  }
  const waves: WaveDefinition[] = []
  // Tasks whose plan entry sets lens: true take a lens although they build on a previous wave.
  const lensOptIn = new Set<string>()
  for (let wave = 0; wave < template.count; wave += 1) {
    const schedule = wave === 0
      ? template.schedule.first
      : template.schedule.cycle[(wave - 1) % template.schedule.cycle.length]
    if (schedule === undefined) throw new TypeError(`missing research schedule for wave ${wave}`)
    const tasks: TaskDefinition[] = []
    // Lanes rotate over every pool, so a pool that has run its waves leaves the others' lanes unchanged.
    const allocation = scheduleResearchPoolLanes(
      wave,
      researchPools.map(pool => ({ id: pool.id, seats: pool.agents })),
      laneCount,
    )
    for (const assigned of allocation.assignments) {
      const pool = researchPools.find(candidate => candidate.id === assigned.poolId)
      if (pool === undefined) throw new TypeError(`missing resolved research pool ${assigned.poolId}`)
      if (wave >= pool.waves) continue
      for (const researcher of assigned.lanes) {
        tasks.push(researchTask({
          wave,
          researcher,
          pool,
          template,
          schedule: schedule[researcher - 1]!,
          objective,
          reconNotes,
          ...(pool.steering === true ? { steers: researchPools.filter(other => other.steering !== true)
            .map(other => ({ pool: other.profile.pool ?? other.id, lanes: other.agents })) } : {}),
        }))
        if (schedule[researcher - 1]?.lens === true) lensOptIn.add(tasks.at(-1)!.id)
      }
    }
    // The required seats of the pools still running; the template's count when every pool runs this wave.
    const running = researchPools.filter(pool => wave < pool.waves)
    const quorum = running.length === researchPools.length ? template.minSuccessfulTasks
      : Math.max(1, running.filter(pool => !pool.profile.optional).reduce((sum, pool) => sum + pool.agents, 0))
    waves.push({ id: `wave-${wave}`, tasks, minSuccessfulTasks: quorum,
      minDistinctActors: running.length === researchPools.length ? template.minDistinctActors : quorum })
  }
  if (lenses !== undefined) {
    // Lens-taking lanes: pools that take lenses in this wave (all waves, or the first lensWaves), lanes that build
    // on nothing or whose plan entry sets lens: true; in task order (pools, then lanes).
    const takers = waves.map((wave, index) => wave.tasks.filter(task => index < (lenses.pools.get(task.modelPool!) ?? 0)
      && (task.research!.buildsOn === 'none' || lensOptIn.has(task.id))))
    const deal = dealLenses(takers.map(tasks => tasks.length), lenses.ids.length)
    for (const [wave, tasks] of takers.entries()) {
      for (const [lane, task] of tasks.entries()) task.research = { ...task.research!, lens: lenses.ids[deal[wave]![lane]!]! }
    }
  }
  return { id: stage.id, kind: stage.kind, objective: stage.objective, waves }
}

/** modelPools[].waitFor: run waves up to `afterWave` (default 0) with everyone, then wait for another pool's waves. */
function validatePoolWait(manifest: AuditManifestV2, pool: ManifestModelPool): void {
  const wait = pool.waitFor as Record<string, unknown> | undefined
  const label = `model pool ${pool.id} waitFor`
  if (wait === null || typeof wait !== 'object' || Array.isArray(wait)
    || Object.keys(wait).some(key => !['pool', 'waves', 'afterWave'].includes(key))) {
    throw new TypeError(`${label} must be an object with pool, waves and optional afterWave`)
  }
  const leader = manifest.modelPools.find(candidate => candidate.id === wait.pool)
  if (pool.agents === 0) throw new TypeError(`${label} needs discovery agents in the pool`)
  if (leader === undefined || leader.id === pool.id || leader.agents === 0) {
    throw new TypeError(`${label}.pool must name another pool with discovery agents`)
  }
  if (leader.waitFor !== undefined) throw new TypeError(`${label}.pool ${leader.id} waits itself; a waited-for pool cannot wait`)
  const leaderWaves = leader.waves ?? manifest.maxDiscoveryWaves, ownWaves = pool.waves ?? manifest.maxDiscoveryWaves
  if (!Number.isSafeInteger(wait.waves) || Number(wait.waves) < 1 || Number(wait.waves) > leaderWaves) {
    throw new TypeError(`${label}.waves must be a whole number from 1 to ${leader.id}'s waves (${leaderWaves})`)
  }
  const afterWave = wait.afterWave ?? 0
  if (!Number.isSafeInteger(afterWave) || Number(afterWave) < 0 || Number(afterWave) + 1 >= ownWaves) {
    throw new TypeError(`${label}.afterWave must be a wave this pool runs before its last (0 to ${ownWaves - 2})`)
  }
}

function manifestResearchPools(manifest: AuditManifestV2): readonly ManifestModelPool[] {
  if (manifest.modelPools.length < 1) throw new TypeError('modelPools must contain at least one pool')
  const ids = new Set<string>()
  const namespaces = new Set<string>()
  for (const pool of manifest.modelPools) {
    if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(pool.id)) throw new TypeError(`invalid model pool id: ${pool.id}`)
    if (ids.has(pool.id)) throw new TypeError(`duplicate model pool id: ${pool.id}`)
    if (!Number.isSafeInteger(pool.agents) || pool.agents < 0) throw new TypeError(`model pool ${pool.id} agents must be a non-negative integer`)
    if (pool.agents > 64) throw new TypeError(`model pool ${pool.id} exceeds the 64-seat safety ceiling`)
    if (pool.model.trim() === '') {
      throw new TypeError(`model pool ${pool.id} has incomplete execution identity`)
    }
    if (pool.backend === 'codex' || pool.backend === 'claude') {
      if (typeof pool.credentialSource !== 'string' || pool.credentialSource.trim() === '') {
        throw new TypeError(`model pool ${pool.id} has incomplete execution identity`)
      }
      if (pool.provider !== undefined || pool.connection !== undefined) {
        throw new TypeError(`model pool ${pool.id} may not set a provider connection for ${pool.backend}`)
      }
    } else {
      if (pool.backend !== 'dsh-chat-completions') {
        throw new TypeError(`model pool ${pool.id} must use the native DSH Chat Completions backend`)
      }
      if (typeof pool.provider !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(pool.provider)
        || pool.connection === undefined || pool.connection.baseUrl.length > 2_048) {
        throw new TypeError(`model pool ${pool.id} has incomplete provider connection`)
      }
      let endpoint: URL
      try { endpoint = new URL(pool.connection.baseUrl) } catch { throw new TypeError(`model pool ${pool.id} has an invalid baseUrl`) }
      if ((endpoint.protocol !== 'https:'
          && !(endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)))
        || endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== '') {
        throw new TypeError(`model pool ${pool.id} has an invalid baseUrl`)
      }
      if (!/^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(pool.connection.apiKeyEnv)) {
        throw new TypeError(`model pool ${pool.id} has an invalid apiKeyEnv`)
      }
    }
    if (pool.backend === 'claude' && !/^CLAUDE_[A-Z0-9_]*OAUTH_TOKEN$/.test(pool.credentialSource ?? '')) {
      throw new TypeError(`model pool ${pool.id} requires a Claude OAuth token binding`)
    }
    if (pool.fallbackCredentialSources !== undefined) {
      if (pool.backend !== 'claude') {
        throw new TypeError(`model pool ${pool.id}: fallbackCredentialSources is only supported on Claude pools`)
      }
      if (!Array.isArray(pool.fallbackCredentialSources)
        || !validClaudeAccounts([pool.credentialSource, ...pool.fallbackCredentialSources])) {
        throw new TypeError(`model pool ${pool.id} has invalid fallbackCredentialSources: ${CLAUDE_FALLBACK_RULE}`)
      }
    }
    if (!validCodexAccessProgram(pool.backend, pool.cyberAccessProgram)) {
      throw new TypeError(`model pool ${pool.id} has invalid cyberAccessProgram`)
    }
    if (!['none', 'low', 'medium', 'high', 'max'].includes(pool.reasoningEffort)) {
      throw new TypeError(`model pool ${pool.id} has invalid reasoningEffort`)
    }
    if (['codex', 'claude'].includes(pool.backend) && pool.thinking !== undefined) {
      throw new TypeError(`model pool ${pool.id} may not set thinking for ${pool.backend}`)
    }
    if (!['codex', 'claude'].includes(pool.backend) && !['enabled', 'disabled'].includes(pool.thinking ?? '')) {
      throw new TypeError(`model pool ${pool.id} must set thinking to enabled or disabled`)
    }
    if (!['codex', 'claude'].includes(pool.backend) && pool.reasoningEffort === 'medium') {
      throw new TypeError(`model pool ${pool.id} uses unsupported DeepSeek reasoningEffort medium`)
    }
    if (!['codex', 'claude'].includes(pool.backend) && ((pool.thinking === 'disabled') !== (pool.reasoningEffort === 'none'))) {
      throw new TypeError(`model pool ${pool.id} must pair disabled thinking with none reasoningEffort`)
    }
    validateSubagentPolicy(pool.subagents?.default, `model pool ${pool.id} subagent default`)
    for (const [stage, policy] of Object.entries(pool.subagents.stages ?? {})) {
      if (!AUDIT_STAGES.includes(stage as AuditStageKind)) {
        throw new TypeError(`model pool ${pool.id} has invalid subagent stage override`)
      }
      if (stage !== 'discovery' && !routes(manifest, stage as AuditStageKind).includes(pool.id)) {
        throw new TypeError(`model pool ${pool.id} has unused subagent stage override ${stage}`)
      }
      validateSubagentPolicy(policy, `model pool ${pool.id} subagent stage ${stage}`)
    }
    const subagentPolicies = [pool.subagents.default, ...Object.values(pool.subagents.stages ?? {})]
    if (pool.backend !== 'codex' && subagentPolicies.some(policy => policy.mode === 'native')) {
      throw new TypeError(`model pool ${pool.id} backend ${pool.backend} does not support bounded native subagents`)
    }
    if (typeof pool.required !== 'boolean') {
      throw new TypeError(`model pool ${pool.id} must set a boolean required flag`)
    }
    if (pool.lenses !== undefined && typeof pool.lenses !== 'boolean') throw new TypeError(`model pool ${pool.id} lenses must be true or false`)
    if (pool.lensWaves !== undefined) {
      if (!Number.isSafeInteger(pool.lensWaves) || pool.lensWaves < 1 || pool.lensWaves > manifest.maxDiscoveryWaves) {
        throw new TypeError(`model pool ${pool.id} lensWaves must be a whole number from 1 to maxDiscoveryWaves (${manifest.maxDiscoveryWaves})`)
      }
      if (pool.lenses === false || pool.agents === 0) throw new TypeError(`model pool ${pool.id} sets lensWaves but takes no lenses`)
    }
    // The pool's discovery waves are sealed as the waves its tasks are in, not as a field.
    if (pool.waves !== undefined) {
      if (!Number.isSafeInteger(pool.waves) || pool.waves < 1 || pool.waves > manifest.maxDiscoveryWaves) {
        throw new TypeError(`model pool ${pool.id} waves must be a whole number from 1 to maxDiscoveryWaves (${manifest.maxDiscoveryWaves})`)
      }
      if (pool.agents === 0) throw new TypeError(`model pool ${pool.id} sets waves but has no discovery agents`)
    }
    if (pool.waitFor !== undefined) validatePoolWait(manifest, pool)
    if (pool.steering !== undefined) validateSteeringPool(manifest, pool)
    const advisorIssue = pool.advisor === undefined ? undefined : advisorPolicyIssue(advisorPolicy(pool.advisor))
    if (advisorIssue !== undefined) throw new TypeError(`model pool ${pool.id} has an invalid advisor: ${advisorIssue}`)
    const namespace = researchPoolNamespace(pool.id)
    if (namespaces.has(namespace)) throw new TypeError(`model pool ${pool.id} has a duplicate observation namespace`)
    ids.add(pool.id)
    namespaces.add(namespace)
  }
  if (!manifest.modelPools.some(pool => pool.required && pool.agents > 0 && pool.steering === undefined)) {
    throw new TypeError('discovery requires at least one required model pool')
  }
  // A pool's prompt file is sealed as its texts (definition.poolPrompts), not as a file name; its
  // lens setting as the lenses its tasks get.
  return deepClone(manifest.modelPools).map(({ promptFile: _promptFile, lenses: _lenses, lensWaves: _lensWaves, waves: _waves,
    waitFor: _waitFor, steering: _steering, advisor, ...pool }) => ({ ...pool, ...(advisor === undefined ? {} : { advisor: advisorPolicy(advisor) }) }))
}

/** modelPools[].steering: one pool with one discovery agent judges the other pools' waves (steering.ts). It runs one
 * wave fewer than the longest other pool, takes no lenses, sets no waves and takes no waitFor either way (the
 * other pools wait for its runs by themselves). */
function validateSteeringPool(manifest: AuditManifestV2, pool: ManifestModelPool): void {
  const label = `model pool ${pool.id} steering`
  const steering = pool.steering as unknown
  if (steering !== true && (steering === null || typeof steering !== 'object' || Array.isArray(steering)
    || Object.keys(steering).some(key => !Object.hasOwn(STEERING_LIMITS, key)))) {
    throw new TypeError(`${label} must be true or an object with repeatThreshold, flatRunsToStop, collectMinutes and waitMinutes`)
  }
  for (const [key, limits] of Object.entries(STEERING_LIMITS)) {
    const value = steering === true ? undefined : (steering as Record<string, unknown>)[key]
    if (value !== undefined && !(Number.isSafeInteger(value) && Number(value) >= limits.min && Number(value) <= limits.max)) {
      throw new TypeError(`${label}.${key} must be a whole number from ${limits.min} to ${limits.max}`)
    }
  }
  if (manifest.modelPools.filter(candidate => candidate.steering !== undefined).length > 1) throw new TypeError('only one model pool may steer')
  if (pool.agents !== 1) throw new TypeError(`${label} needs exactly one discovery agent`)
  if (pool.lenses !== undefined || pool.lensWaves !== undefined) throw new TypeError(`${label}: a steering pool takes no lenses`)
  if (pool.waves !== undefined) throw new TypeError(`${label}: a steering pool runs one wave fewer than the longest other pool; remove waves`)
  if (pool.waitFor !== undefined || manifest.modelPools.some(candidate => candidate.waitFor?.pool === pool.id)) {
    throw new TypeError(`${label}: a steering pool takes no waitFor and no pool may name it in waitFor (the other pools wait for its runs by themselves)`)
  }
  const others = manifest.modelPools.filter(candidate => candidate.id !== pool.id && candidate.agents > 0)
  if (others.length === 0 || Math.max(...others.map(candidate => candidate.waves ?? manifest.maxDiscoveryWaves)) < 2) {
    throw new TypeError(`${label} needs another discovery pool with at least 2 waves`)
  }
}

/** The sealed steering policy, with defaults; undefined when no pool steers. */
function steeringPolicy(manifest: AuditManifestV2): SteeringPolicy | undefined {
  const pool = manifest.modelPools.find(candidate => candidate.steering !== undefined)
  if (pool === undefined) return undefined
  const settings = pool.steering === true ? {} : pool.steering!
  return { poolId: pool.id, repeatThreshold: settings.repeatThreshold ?? STEERING_DEFAULTS.repeatThreshold,
    flatRunsToStop: settings.flatRunsToStop ?? STEERING_DEFAULTS.flatRunsToStop,
    collectMinutes: settings.collectMinutes ?? STEERING_DEFAULTS.collectMinutes, waitMinutes: settings.waitMinutes ?? STEERING_DEFAULTS.waitMinutes }
}

/** A manifest advisor with its defaults: 3 answers per attempt at high effort. */
function advisorPolicy(advisor: Partial<AdvisorPolicy>): AdvisorPolicy {
  return { ...advisor, maxUses: advisor.maxUses ?? 3, reasoningEffort: advisor.reasoningEffort ?? 'high' } as AdvisorPolicy
}

function subagentPolicy(pool: ManifestModelPool, stage: SubagentStage): SubagentPolicy {
  return pool.subagents.stages?.[stage] ?? pool.subagents.default
}

function resolvedResearchPools(pools: readonly ManifestModelPool[], waves: ReadonlyMap<string, number>,
  steeringPoolId?: string): readonly ResolvedResearchPool[] {
  return pools.filter(pool => pool.agents > 0).map(pool => {
    const providerClass: ProviderClass = ['codex', 'claude'].includes(pool.backend) ? 'core' : 'additive'
    return {
      id: pool.id,
      ...(pool.id === steeringPoolId ? { steering: true as const } : {}),
      taskIdPrefix: pool.id === 'luna' ? 'core' : pool.id === 'deepseek' ? 'additive' : `pool-${pool.id}`,
      workspaceKeyPrefix: pool.id === 'luna'
        ? 'core-research'
        : pool.id === 'deepseek'
          ? 'additive-research'
          : `pool-${pool.id}-research`,
      agents: pool.agents,
      waves: waves.get(pool.id)!,
      profile: {
        providerClass,
        backend: pool.backend,
        ...(pool.backend === 'claude' || /^[A-Z][A-Z0-9_]{0,119}_AUTH_JSON$/.test(pool.credentialSource ?? '')
          ? { credentialSource: pool.credentialSource } : {}),
        ...(pool.fallbackCredentialSources === undefined ? {} : { fallbackCredentialSources: pool.fallbackCredentialSources }),
        ...(pool.advisor === undefined ? {} : { advisor: advisorPolicy(pool.advisor) }),
        ...(pool.provider === undefined ? {} : { provider: pool.provider }),
        ...(pool.connection === undefined ? {} : { connection: pool.connection }),
        pool: pool.id,
        reasoning: pool.reasoningEffort,
        ...(pool.thinking === undefined ? {} : { thinking: pool.thinking }),
        subagents: subagentPolicy(pool, 'discovery'),
        optional: !pool.required,
        workspaceMode: 'fresh-pristine',
        model: pool.model,
        ...(pool.cyberAccessProgram === undefined ? {} : { cyberAccessProgram: pool.cyberAccessProgram }),
      },
    }
  })
}


function routes(manifest: AuditManifestV2, stage: AuditStageKind): readonly string[] {
  if (stage === 'discovery') return manifest.modelPools.filter(pool => pool.agents > 0).map(pool => pool.id)
  const route = manifest.stageModelPools[stage]
  // Recon defaults to the first required discovery pool.
  if (stage === 'recon' && route === undefined && manifest.stages.includes('recon')) {
    return manifest.modelPools.filter(pool => pool.required && pool.agents > 0 && pool.steering === undefined).slice(0, 1).map(pool => pool.id)
  }
  return typeof route === 'string' ? [route] : route ?? []
}

/** The scope file's text, sealed only when the manifest names one. */
function auditScope(manifest: AuditManifestV2, scopeContents: unknown): string | undefined {
  if (manifest.scopeFile === undefined) {
    if (scopeContents !== undefined) throw new TypeError('scope text requires scopeFile')
    return undefined
  }
  if (typeof manifest.scopeFile !== 'string' || manifest.scopeFile.trim() === '') throw new TypeError('scopeFile must name a file')
  if (typeof scopeContents !== 'string') throw new TypeError('scopeFile contents are required')
  const scope = scopeContents.replace(/\r\n/g, '\n').trim()
  if (scope === '') throw new TypeError('scopeFile must not be empty')
  if (new TextEncoder().encode(scope).byteLength > AUDIT_SCOPE_MAX_BYTES) {
    throw new TypeError(`scopeFile must be at most ${AUDIT_SCOPE_MAX_BYTES} bytes`)
  }
  return scope
}

export function compileSecurityAuditV1(value: unknown, promptContents: unknown, scopeContents?: unknown,
  poolPromptContents?: Readonly<Record<string, unknown>>): ReleasePackageBody {
  object(value, 'audit manifest')
  const manifest = value as unknown as AuditManifestV2
  validateStages(manifest.stages)
  // The lens list is optional and checked on its own; without it no lens data is sealed.
  const stagePrompts: StagePrompts = validateStagePrompts(withoutLenses(promptContents), manifest.stages)
  const lenses = promptFileLenses(promptContents)
  const scope = auditScope(manifest, scopeContents)
  const { scopeRules, scopeReminder, pocCapture, pocReview, submitCheck: submitCheckText, researchDelta, searchFollowUp, reportSeverity,
    handoffPrefilled, lensIntro, coverageGapHunter, timeBudget, severityFacts, computedSeverityReport, advisor, advisorSystem, verificationDepth,
    ...instructions } = promptFileInstructions(promptContents)
  if (manifest.computedSeverity !== undefined && typeof manifest.computedSeverity !== 'boolean') throw new TypeError('computedSeverity must be a boolean')
  // Only true changes the release, so a manifest without it (or with false) keeps its digest.
  const computedSeverity = manifest.computedSeverity === true
  if (computedSeverity && !(manifest.stages.includes('verification') && manifest.stages.includes('reporting'))) {
    throw new TypeError('computedSeverity requires the verification and reporting stages')
  }
  const timeBudgetMinutes = manifest.researchTimeBudgetMinutes
  if (timeBudgetMinutes !== undefined && (!Number.isSafeInteger(timeBudgetMinutes)
    || timeBudgetMinutes < RESEARCH_TIME_BUDGET_LIMITS.min || timeBudgetMinutes > RESEARCH_TIME_BUDGET_LIMITS.max)) {
    throw new TypeError('researchTimeBudgetMinutes must be a whole number of minutes from 5 to 1440')
  }
  if (timeBudgetMinutes !== undefined && !manifest.stages.includes('discovery')) throw new TypeError('researchTimeBudgetMinutes requires discovery')
  const reviewBudget = manifest.negativeReviewTimeBudgetMinutes
  if (reviewBudget !== undefined && !(Number.isSafeInteger(reviewBudget) && reviewBudget >= 5 && reviewBudget <= 1440)) {
    throw new TypeError('negativeReviewTimeBudgetMinutes must be a whole number of minutes from 5 to 1440')
  }
  if (reviewBudget !== undefined && !manifest.stages.includes('negative-review')) throw new TypeError('negativeReviewTimeBudgetMinutes requires negative-review')
  const verificationBudget = manifest.verificationTimeBudgetMinutes
  if (verificationBudget !== undefined && !(Number.isSafeInteger(verificationBudget) && verificationBudget >= 5 && verificationBudget <= 1440)) {
    throw new TypeError('verificationTimeBudgetMinutes must be a whole number of minutes from 5 to 1440')
  }
  const topReferences = manifest.verificationTopReferences
  if (topReferences !== undefined && !(Number.isSafeInteger(topReferences) && topReferences >= 1 && topReferences <= 100)) {
    throw new TypeError('verificationTopReferences must be a whole number from 1 to 100')
  }
  if ((verificationBudget !== undefined || topReferences !== undefined) && !manifest.stages.includes('verification')) {
    throw new TypeError('verificationTimeBudgetMinutes and verificationTopReferences require verification')
  }
  if (manifest.coverageMode !== undefined && !['blind', 'gap-hunter'].includes(manifest.coverageMode)) {
    throw new TypeError('coverageMode must be "blind" or "gap-hunter"')
  }
  // Only "gap-hunter" changes the release, so a manifest without it (or with "blind") keeps its digest.
  const gapHunter = manifest.coverageMode === 'gap-hunter'
  if (gapHunter && !(manifest.stages.includes('synthesis') && manifest.stages.includes('coverage'))) {
    throw new TypeError('coverageMode "gap-hunter" requires the synthesis and coverage stages')
  }
  if (typeof manifest.promptFile !== 'string' || manifest.promptFile.trim() === '') throw new TypeError('promptFile is required')
  if (manifest.stopOnSaturation !== undefined && typeof manifest.stopOnSaturation !== 'boolean') throw new TypeError('stopOnSaturation must be a boolean')
  if (manifest.saturationCounts !== undefined && !['high-critical', 'any-severity'].includes(manifest.saturationCounts)) {
    throw new TypeError("saturationCounts must be 'high-critical' or 'any-severity'")
  }
  if (manifest.waveZeroBarrier !== undefined && typeof manifest.waveZeroBarrier !== 'boolean') throw new TypeError('waveZeroBarrier must be a boolean')
  if (manifest.discoveryLimitAction !== undefined && !['close', 'hold'].includes(manifest.discoveryLimitAction)) {
    throw new TypeError('discoveryLimitAction must be "close" or "hold"')
  }
  if (manifest.keepPocs !== undefined && typeof manifest.keepPocs !== 'boolean') throw new TypeError('keepPocs must be a boolean')
  // Only true changes the release, so a manifest without it (or with false) keeps its digest.
  const keepPocs = manifest.keepPocs === true
  if (keepPocs && !(manifest.stages.includes('discovery') && manifest.stages.includes('verification'))) {
    throw new TypeError('keepPocs requires the discovery and verification stages')
  }
  if (manifest.reconLeads !== undefined && typeof manifest.reconLeads !== 'boolean') throw new TypeError('reconLeads must be a boolean')
  // Only true changes the release, so a manifest without it (or with false) keeps its digest.
  const reconLeads = manifest.reconLeads === true
  if (reconLeads && !manifest.stages.includes('recon')) throw new TypeError('reconLeads requires the recon stage')
  if (manifest.submitCheck !== undefined && typeof manifest.submitCheck !== 'boolean') throw new TypeError('submitCheck must be a boolean')
  // On by default; "submitCheck": false leaves the release without it.
  const submitCheck = manifest.submitCheck !== false
  positiveInteger(manifest.maxDiscoveryWaves, 'maxDiscoveryWaves')
  if (manifest.maxDiscoveryWaves > 64) throw new TypeError('maxDiscoveryWaves must be between 1 and 64')
  if (typeof manifest.objective !== 'string' || manifest.objective.trim() === '') throw new TypeError('objective must not be empty')
  if (manifest.environment === undefined && manifest.target.environment !== 'disposable-non-production') {
    throw new TypeError('target.environment must be disposable-non-production')
  }
  positiveInteger(manifest.limits.maxDiscoveryRuntimeMs, 'limits.maxDiscoveryRuntimeMs')
  if (manifest.environment?.buildRequired !== undefined && typeof manifest.environment.buildRequired !== 'boolean') {
    throw new TypeError('environment.buildRequired must be a boolean')
  }
  const commandTimeout = manifest.environment?.commandTimeoutMinutes
  if (commandTimeout !== undefined && !(Number.isSafeInteger(commandTimeout) && commandTimeout >= 1 && commandTimeout <= 720)) {
    throw new TypeError('environment.commandTimeoutMinutes must be a whole number of minutes between 1 and 720')
  }
  const buildSnapshot = manifest.environment?.buildSnapshot === undefined ? undefined
    : resolveBuildSnapshot(manifest.environment.buildSnapshot)
  const container = manifest.environment?.container === undefined ? undefined
    : resolveContainerSize(manifest.environment.container as { memoryMiB: number, vcpu?: number, diskMB?: number })
  const pools = manifestResearchPools(manifest)
  for (const pool of manifest.modelPools) {
    if (pool.lenses === false && lenses === undefined) throw new TypeError(`model pool ${pool.id} sets lenses: false, but the prompt file has no lenses`)
  }
  for (const pool of manifest.modelPools) {
    if (pool.lensWaves !== undefined && lenses === undefined) throw new TypeError(`model pool ${pool.id} sets lensWaves, but the prompt file has no lenses`)
  }
  // Each lens-taking pool with the number of discovery waves its lanes take lenses in (all of them by default).
  const lensPools = new Map(manifest.modelPools.filter(pool => pool.agents > 0 && pool.lenses !== false && pool.steering === undefined)
    .map(pool => [pool.id, pool.lensWaves ?? Number.POSITIVE_INFINITY] as const))
  if (lenses !== undefined && lensPools.size === 0) throw new TypeError('lenses need at least one discovery pool without lenses: false')
  for (const stage of manifest.stages.filter(stage => stage !== 'discovery')) {
    const selected = routes(manifest, stage)
    if (selected.length < 1 || (stage !== 'negative-review' && selected.length !== 1)
      || selected.length > 8 || selected.some(id => !pools.some(pool => pool.id === id))) {
      throw new TypeError(`stageModelPools.${stage} must select ${stage === 'negative-review' ? 'one to eight pools' : 'one pool'}`)
    }
  }
  if (manifest.forceSearch !== undefined && typeof manifest.forceSearch !== 'boolean') throw new TypeError('forceSearch must be a boolean')
  if (manifest.forceSearch === false && manifest.forceSearchStages !== undefined) throw new TypeError('forceSearchStages requires forceSearch')
  if (manifest.nativeSearch === false && manifest.forceSearch !== false) throw new TypeError('nativeSearch cannot be disabled while forceSearch is enabled')
  const searchConnection = manifest.nativeSearch === false ? undefined : manifest.nativeSearch?.searchConnection
    ?? { provider: 'exa' as const, apiKeyEnv: 'EXA_API_KEY' }
  if (searchConnection !== undefined && searchConnection.provider !== 'exa') throw new TypeError('use the official native Exa search connection')
  if (manifest.stages.includes('recon') && searchConnection === undefined) throw new TypeError(RECON_SEARCH_REQUIRED)
  if (manifest.forceSearchStages !== undefined && !Array.isArray(manifest.forceSearchStages)) throw new TypeError('forceSearchStages must be an array')
  const forceSearchStages = manifest.forceSearchStages ?? DEFAULT_FORCE_SEARCH_STAGES.filter(stage => manifest.stages.includes(stage as AuditStageKind))
  if (forceSearchStages.some(stage => !manifest.stages.includes(stage as AuditStageKind))) throw new TypeError('forceSearchStages must select enabled stages')
  if (manifest.forceSearchWaves !== undefined && (manifest.forceSearch === false || !forceSearchStages.includes('discovery'))) {
    throw new TypeError('forceSearchWaves requires forceSearch in discovery')
  }
  if (manifest.forceSearchWaves !== undefined && !(Number.isSafeInteger(manifest.forceSearchWaves)
    && manifest.forceSearchWaves >= 1 && manifest.forceSearchWaves <= manifest.maxDiscoveryWaves)) {
    throw new TypeError('forceSearchWaves must be a whole number from 1 to maxDiscoveryWaves')
  }
  if (manifest.searchLimits !== undefined && searchConnection === undefined) throw new TypeError('searchLimits requires native search')

  function task(id: string, kind: keyof typeof outputs, stage?: AuditStageKind, poolId?: string): TaskDefinition {
    const pool = poolId === undefined ? undefined : pools.find(pool => pool.id === poolId)!
    const providerClass = pool === undefined ? 'deterministic' : ['codex', 'claude'].includes(pool.backend) ? 'core' : 'additive'
    return {
      id, logicalRole: pool === undefined ? 'lead' : ['negative-review', 'verification'].includes(kind) ? 'verifier' : 'security-researcher',
      objective: stage === undefined ? 'Preserve source and evidence integrity.' : stagePrompts[stage]!,
      providerClass, model: pool?.model ?? 'deterministic', reasoning: pool?.reasoningEffort ?? 'max',
      ...(pool === undefined ? {} : { backend: pool.backend, modelPool: pool.id,
        ...(pool.cyberAccessProgram === undefined ? {} : { cyberAccessProgram: pool.cyberAccessProgram }),
        ...(pool.backend === 'claude' || /^[A-Z][A-Z0-9_]{0,119}_AUTH_JSON$/.test(pool.credentialSource ?? '')
          ? { credentialSource: pool.credentialSource } : {}), subagents: subagentPolicy(pool, stage!),
        ...(pool.fallbackCredentialSources === undefined ? {} : { fallbackCredentialSources: pool.fallbackCredentialSources }),
        ...(pool.advisor === undefined ? {} : { advisor: advisorPolicy(pool.advisor) }),
        ...(pool.provider === undefined ? {} : { provider: pool.provider }),
        ...(pool.connection === undefined ? {} : { connection: pool.connection }),
        ...(pool.thinking === undefined ? {} : { thinking: pool.thinking }) }),
      promptKind: kind, visibility: ['preflight', 'recon', 'coverage-challenge'].includes(kind) ? 'none' : 'all-accepted',
      workspaceMode: pool === undefined ? 'control' : 'fresh-pristine', workspaceKey: id,
      output: { ...deepClone(outputs[kind]), requiredFiles: [...outputs[kind].requiredFiles,
        ...(requiresSubmission({ providerClass, promptKind: kind }) ? [SUBMISSION_PATH] : [])], requiredSections: [] },
      retryPolicy: retryPolicyFor(providerClass, kind),
    }
  }
  const wave = (id: string, tasks: TaskDefinition[]): WaveDefinition => ({ id, tasks, minSuccessfulTasks: tasks.length, minDistinctActors: tasks.length })
  const stages: StageDefinition[] = [{ id: 'preflight', kind: 'preflight', objective: 'Verify source, tools and baseline without model traffic.',
    waves: [wave('identity-tools-baseline', [task('preflight', 'preflight')])] }]
  const laneCount = Math.max(...pools.map(pool => pool.agents))
  // Each discovery pool runs its own waves (default maxDiscoveryWaves); discovery has as many waves as the longest.
  const poolWaves = new Map(manifest.modelPools.filter(pool => pool.agents > 0 && pool.steering === undefined)
    .map(pool => [pool.id, pool.waves ?? manifest.maxDiscoveryWaves] as const))
  const discoveryWaves = Math.max(...poolWaves.values())
  // The steering pool judges every wave but the last: nothing runs after it to read new leads.
  const steering = steeringPolicy(manifest)
  if (steering !== undefined) poolWaves.set(steering.poolId, discoveryWaves - 1)
  const requiredSeats = pools.filter(pool => pool.required).reduce((sum, pool) => sum + pool.agents, 0)
  for (const stage of manifest.stages) {
    if (stage === 'discovery') {
      stages.push(compileResearchStage({ id: stage, kind: stage, objective: stagePrompts[stage]!, wavesTemplate: {
        count: discoveryWaves, logicalRole: 'security-researcher', outputSchema: 'ack3.research-delta.policy-v3',
        outputPattern: 'waves/wave-{wave}/research-{researcher}.md', scratchPattern: '/workspace/source/test/swarm/lane-{researcher}',
        minSuccessfulTasks: requiredSeats, minDistinctActors: requiredSeats, schedule: researchSchedule(manifest.researchPlan, laneCount),
        ...(keepPocs ? { scratchCapture: SCRATCH_CAPTURE } : {}),
      } }, manifest.objective, resolvedResearchPools(pools, poolWaves, steering?.poolId), manifest.stages.includes('recon'),
      lenses === undefined ? undefined : { ids: lenses.map(lens => lens.id), pools: lensPools }))
      continue
    }
    const poolId = routes(manifest, stage)[0]!
    let waves: WaveDefinition[]
    if (stage === 'recon') {
      const recon = task('recon', 'recon', stage, poolId)
      // reconLeads: recon also writes the first leads.
      if (reconLeads) {
        const files = recon.output.requiredFiles
        recon.output = { ...recon.output, requiredFiles: [...files.filter(path => path !== SUBMISSION_PATH), RECON_LEADS_FILE,
          ...files.filter(path => path === SUBMISSION_PATH)] }
      }
      waves = [wave('web-research', [recon])]
    }
    else if (stage === 'synthesis') waves = [wave('synthesis', [task('synthesizer', 'synthesis', stage, poolId)])]
    else if (stage === 'coverage') {
      const challenge = task('challenge-open-adversarial', 'coverage-challenge', stage, poolId)
      challenge.perspective = 'open-adversarial'
      challenge.observationPrefix = 'OPEN'
      // The gap hunter sees all accepted work, of which only synthesis's summary is mounted (accepted-mounts.ts).
      if (gapHunter) challenge.visibility = 'all-accepted'
      waves = [wave('independent-coverage', [challenge]), wave('coverage-union', [task('coverage-union', 'coverage-union')])]
    } else if (stage === 'negative-review') {
      const reviewers = routes(manifest, stage).map((pool, index) => {
        const id = index === 0 ? 'negative-review-primary' : index === 1 ? 'negative-review-replica' : `negative-review-${index + 1}`
        const reviewer = task(id, 'negative-review', stage, pool)
        reviewer.output = { ...reviewer.output, requiredFiles: [`${id}.md`, SUBMISSION_PATH] }
        return reviewer
      })
      waves = [wave('disposition-review', reviewers), wave('dissent-preserving-review-union', [task('negative-review-union', 'review-union')])]
    } else if (stage === 'verification') waves = [wave('all-eligible-references', [task('verifier', 'verification', stage, poolId)])]
    else {
      const seal: TaskDefinition = { id: 'seal-final', logicalRole: 'lead', objective: 'Seal complete observation and dissent custody.',
        providerClass: 'deterministic', model: 'deterministic', reasoning: 'max', promptKind: 'final-seal', visibility: 'all-accepted',
        workspaceMode: 'control', workspaceKey: 'seal-final', retryPolicy: 'none',
        output: { schema: 'ack3.finding-seal.policy-v2', requiredFiles: ['finding.md'], requiredSections: [] } }
      waves = [wave('final-report', [task('reporter', 'reporting', stage, poolId)]), wave('deterministic-final-seal', [seal])]
    }
    stages.push({ id: stage, kind: stage, objective: stagePrompts[stage]!, waves })
  }
  if (computedSeverity) {
    for (const task of stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))) {
      if (task.providerClass !== 'deterministic' && (task.promptKind === 'verification' || task.promptKind === 'reporting')) task.computedSeverity = true
    }
  }
  if (submitCheck) {
    for (const task of stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))) {
      if (task.providerClass !== 'deterministic') task.submitCheck = true
    }
  }
  const body: ReleasePackageBody = {
    schemaVersion: 2,
    definition: {
      schemaVersion: 2, id: manifest.id,
      target: { repository: manifest.target.repository, commit: manifest.target.commit, tree: manifest.target.tree,
        sourcePackageVersion: 2, production: false, resettable: true,
        runtime: deepClone(manifest.environment === undefined ? manifest.target.runtime! : {
          environmentBindings: manifest.environment.environmentBindings, preflightCommands: manifest.environment.preflightCommands,
          ...(manifest.environment.workspacePreparation === undefined ? {} : { workspacePreparation: manifest.environment.workspacePreparation }),
          // Sealed only when relaxed, so releases with the default keep their digest.
          ...(manifest.environment.buildRequired === false ? { buildRequired: false as const } : {}),
          ...(manifest.environment.commandTimeoutMinutes === undefined ? {}
            : { commandTimeoutMinutes: manifest.environment.commandTimeoutMinutes }),
          ...(container === undefined ? {} : { container }),
          ...(buildSnapshot === undefined ? {} : { buildSnapshot }),
        }) },
      limits: { maxWallTimeMs: manifest.limits.maxDiscoveryRuntimeMs, maxModelCalls: manifest.limits.maxModelCalls,
        ...(manifest.limits.maxInputTokens === undefined ? {} : { maxInputTokens: manifest.limits.maxInputTokens }),
        ...(manifest.limits.maxOutputTokens === undefined ? {} : { maxOutputTokens: manifest.limits.maxOutputTokens }), maxCostUsd: manifest.limits.maxCostUsd,
        phaseMinutes: { discovery: manifest.limits.maxDiscoveryRuntimeMs / 60000 } },
      policy: { outcome: manifest.objective, ...(scope === undefined ? {} : { scope }), completionRules: ['Complete the configured stages and preserve their evidence.'],
        doneWhen: ['Every required configured task and deterministic evidence check succeeds.'],
        notDoneWhen: ['A required task or evidence record is missing.'],
        evidenceRules: ['Preserve observations, original claim conditions, provenance and dissent.'] },
      roles: deepClone(roles), pools: deepClone(pools) as readonly ModelPool[],
      prompts: sealSteeringInstructions(sealReconInstructions({ ...instructions, researchDelta: researchDelta ?? DEFAULT_RESEARCH_DELTA,
        searchFollowUp: searchFollowUp ?? DEFAULT_SEARCH_FOLLOW_UP, reportSeverity: reportSeverity ?? DEFAULT_REPORT_SEVERITY,
        handoffPrefilled: handoffPrefilled ?? DEFAULT_HANDOFF_PREFILLED,
        ...(scope === undefined ? {} : { scopeRules: scopeRules ?? DEFAULT_SCOPE_RULES, scopeReminder: scopeReminder ?? DEFAULT_SCOPE_REMINDER }),
        ...(keepPocs ? { pocCapture: pocCapture ?? DEFAULT_POC_CAPTURE, pocReview: pocReview ?? DEFAULT_POC_REVIEW,
          // The default says earlier tests are absent; with keepPocs the PoC review text says where they are.
          ...(instructions.verificationInstructions === DEFAULT_INSTRUCTIONS.verificationInstructions
            ? { verificationInstructions: DEFAULT_VERIFICATION_WITH_POCS } : {}) } : {}),
        ...(submitCheck ? { submitCheck: submitCheckText ?? DEFAULT_SUBMIT_CHECK } : {}),
        ...(lenses === undefined ? {} : { lensIntro: lensIntro ?? DEFAULT_LENS_INTRO }),
        ...(gapHunter ? { coverageGapHunter: coverageGapHunter ?? DEFAULT_COVERAGE_GAP_HUNTER } : {}),
        ...(timeBudgetMinutes === undefined ? {} : { timeBudget: timeBudget ?? DEFAULT_TIME_BUDGET }),
        ...(topReferences === undefined ? {} : { verificationDepth: verificationDepth ?? DEFAULT_VERIFICATION_DEPTH }),
        ...(!pools.some(pool => pool.advisor !== undefined) ? {}
          : { advisor: advisor ?? DEFAULT_ADVISOR, advisorSystem: advisorSystem ?? DEFAULT_ADVISOR_SYSTEM }),
        ...(computedSeverity ? { severityFacts: severityFacts ?? DEFAULT_SEVERITY_FACTS,
          computedSeverityReport: computedSeverityReport ?? DEFAULT_COMPUTED_SEVERITY_REPORT } : {}) }, manifest.stages.includes('recon')),
        steering !== undefined, reconLeads), stagePrompts,
      ...(searchConnection === undefined ? {} : { nativeSearch: { enabled: true, searchConnection } }),
      ...(manifest.forceSearch === false ? {} : { forceSearchStages: deepClone(forceSearchStages), forceSearch: { enabled: true, promptSet: 'native-exa-v1', ...(searchConnection === undefined ? {} : { searchConnection }) } }),
      ...(manifest.forceSearchWaves === undefined ? {} : { forceSearchWaves: manifest.forceSearchWaves }),
      ...(manifest.searchLimits === undefined ? {} : { searchLimits: deepClone(manifest.searchLimits) }),
      discoverySafetyCeiling: discoveryWaves, stopOnSaturation: manifest.stopOnSaturation ?? true,
      ...(manifest.saturationCounts === 'any-severity' ? { saturationCounts: 'any-severity' as const } : {}),
      ...(manifest.waveZeroBarrier === true ? { waveZeroBarrier: true as const } : {}),
      // Sealed only as "hold", so releases with the default keep their digest.
      ...(manifest.discoveryLimitAction === 'hold' ? { discoveryLimitAction: 'hold' as const } : {}),
      ...(timeBudgetMinutes === undefined ? {} : { researchTimeBudgetMinutes: timeBudgetMinutes }),
      ...(reviewBudget === undefined ? {} : { negativeReviewTimeBudgetMinutes: reviewBudget }),
      ...(verificationBudget === undefined ? {} : { verificationTimeBudgetMinutes: verificationBudget }),
      ...(topReferences === undefined ? {} : { verificationTopReferences: topReferences }),
      // Sealed only when a pool waits, so other releases keep their digest.
      ...(manifest.modelPools.some(pool => pool.waitFor !== undefined) ? { poolWaits: manifest.modelPools
        .filter(pool => pool.waitFor !== undefined).map(pool => ({ poolId: pool.id, afterWave: pool.waitFor!.afterWave ?? 0,
          waitForPool: pool.waitFor!.pool, waves: pool.waitFor!.waves })) } : {}), stages,
      // Sealed only when a pool steers or recon writes leads, so other releases keep their digest.
      ...(steering === undefined ? {} : { steering }),
      ...(reconLeads ? { reconLeads: true as const } : {}),
    },
    ...(manifest.environment === undefined ? {} : { environment: { image: manifest.environment.image } }),
  }
  // Sealed only when the prompt file lists lenses, so other releases keep their digest.
  if (lenses !== undefined) body.definition.lenses = lenses
  // Sealed only when a pool names its own prompt file, so other releases keep their digest.
  const poolPrompts = sealPoolPrompts(manifest.modelPools, poolPromptContents, body.definition)
  if (poolPrompts !== undefined) body.definition.poolPrompts = poolPrompts
  validateReleasePackage(body)
  return body
}

/** environment.buildSnapshot with its default time limit; checked like the sealed value. */
function resolveBuildSnapshot(value: { commands: readonly string[]; timeoutMinutes?: number }): BuildSnapshotPlan {
  const plan = { commands: [...value.commands ?? []], timeoutMinutes: value.timeoutMinutes ?? BUILD_SNAPSHOT_LIMITS.defaultMinutes }
  assertBuildSnapshotPlan(plan)
  return plan
}

