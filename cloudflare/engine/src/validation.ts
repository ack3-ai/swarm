import { assertBuildSnapshotPlan, assertContainerSize } from './container-resource-diagnostics.js'
import { configuredResearchTaskPoolId } from './research-scheduler.js'
import { ADVISOR_POLICY_KEYS, advisorAppliesToResearch, modelHeaderCredentialNames, validAdvisorPolicy, validClaudeAccounts, validCodexAccessProgram } from '../container/reasoning-config.mjs'
import {
  AUDIT_SCOPE_MAX_BYTES, INSTRUCTION_KEYS, POC_INSTRUCTION_KEYS, RESEARCH_DELTA_INSTRUCTION_KEYS, SCOPE_INSTRUCTION_KEYS, SCRATCH_CAPTURE,
  SEARCH_FOLLOW_UP_INSTRUCTION_KEYS, REPORT_SEVERITY_INSTRUCTION_KEYS, HANDOFF_PREFILLED_INSTRUCTION_KEYS, SUBMIT_CHECK_INSTRUCTION_KEYS, LENS_INSTRUCTION_KEYS,
  COVERAGE_GAP_HUNTER_INSTRUCTION_KEYS, TIME_BUDGET_INSTRUCTION_KEYS, ADVISOR_INSTRUCTION_KEYS, VERIFICATION_DEPTH_INSTRUCTION_KEYS, RESEARCH_TIME_BUDGET_LIMITS, COMPUTED_SEVERITY_INSTRUCTION_KEYS,
  validateStagePrompts, validateStages,
} from './methods/system-prompts.js'
import { SCRATCH_DIRECTORY_PATTERN } from '../container/scratch-rules.mjs'
import { promptPlaceholders } from './pool-prompts.js'
import {
  STAGE_KINDS,
  type ExperimentDefinition,
  type ReleasePackageBody,
  type RunCursor,
  type SubagentStage,
  type TaskDefinition,
} from './contracts.js'
import { canonicalJson } from './canonical.js'
import { requiresSubmission, SUBMISSION_PATH } from './submission.js'
import { taskBackend } from './provider-identity.js'
import { requestedEnvironmentImageDigest } from './environment-image.js'
import { RECON_INSTRUCTION_KEYS, validateReconRelease } from './recon.js'
import { validateSealedLenses } from './lenses.js'
import {
  isSteeringPool, isSteeringTask, STEERING_INSTRUCTION_KEYS, STEERING_LIMITS, STEERING_PROMPT_KEYS, STEERING_PROMPT_PLACEHOLDERS, STEERING_ROLE,
  steeredLanes,
} from './steering.js'

const idPattern = /^[a-z0-9][a-z0-9._-]{0,99}$/
const shaPattern = /^[0-9a-f]{40,64}$/
const outputPathPattern = /^[A-Za-z0-9.][A-Za-z0-9._/-]{0,239}$/
export const CLAUDE_FALLBACK_RULE = 'list 1 to 7 different CLAUDE_*OAUTH_TOKEN bindings, none equal to credentialSource or CLAUDE_CODE_OAUTH_TOKEN'

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TypeError(message)
}

function requireRecord(value: unknown, path: string): asserts value is Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), `${path} must be an object`)
}

function rejectUnknownKeys(value: unknown, allowed: readonly string[], path: string): void {
  requireRecord(value, path)
  const unknown = Object.keys(value).filter(key => !allowed.includes(key)).toSorted()
  requireValue(unknown.length === 0, `${path} has unknown keys: ${unknown.join(', ')}`)
}

function validateSubagentPolicy(value: unknown, path: string): void {
  requireRecord(value, path)
  if (value.mode === 'disabled') {
    rejectUnknownKeys(value, ['mode'], path)
    return
  }
  requireValue(value.mode === 'native', `${path} has invalid mode`)
  rejectUnknownKeys(value, ['mode', 'maxConcurrent'], path)
  requireValue(Number.isSafeInteger(value.maxConcurrent)
    && (value.maxConcurrent as number) >= 1 && (value.maxConcurrent as number) <= 8,
  `${path}.maxConcurrent must be from 1 to 8`)
}

function validateSearchConnection(search: unknown, path: string): void {
  const connection = search as Record<string, unknown>
  if (connection?.provider === 'exa') {
    rejectUnknownKeys(search, ['provider', 'apiKeyEnv'], path)
    requireValue(typeof connection.apiKeyEnv === 'string' && /^[A-Z][A-Z0-9_]*_API_KEY$/.test(connection.apiKeyEnv),
      'search apiKeyEnv must name an API key environment variable')
    return
  }
  rejectUnknownKeys(search, ['baseUrl', 'apiKeyEnv', 'model'], path)
  requireValue(typeof connection.baseUrl === 'string', 'search baseUrl must be a string')
  const endpoint = new URL(connection.baseUrl)
  requireValue(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:'
    && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)),
  'search baseUrl must use HTTPS or local HTTP')
  requireValue(!endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash,
    'search baseUrl must not contain credentials, query, or fragment')
  requireValue(typeof connection.apiKeyEnv === 'string' && /^[A-Z][A-Z0-9_]*_API_KEY$/.test(connection.apiKeyEnv),
    'search apiKeyEnv must name an API key environment variable')
  requireValue(typeof connection.model === 'string' && connection.model.trim().length > 0,
    'search model must be non-empty')
}

function validateDefinitionShape(definition: ExperimentDefinition): void {
  rejectUnknownKeys(definition, [
    'schemaVersion', 'id', 'target', 'limits', 'policy', 'prompts', 'stagePrompts', 'roles', 'pools',
    'discoverySafetyCeiling', 'stopOnSaturation', 'saturationCounts', 'discoveryLimitAction', 'researchTimeBudgetMinutes', 'negativeReviewTimeBudgetMinutes', 'verificationTimeBudgetMinutes', 'verificationTopReferences', 'poolWaits', 'waveZeroBarrier', 'stages', 'forceSearch', 'forceSearchStages', 'forceSearchWaves', 'searchLimits', 'nativeSearch', 'poolPrompts',
    'lenses', 'steering', 'reconLeads',
  ], 'experiment')
  rejectUnknownKeys(definition.target, [
    'repository', 'commit', 'tree', 'sourcePackageVersion', 'production', 'resettable', 'runtime',
  ], 'experiment.target')
  rejectUnknownKeys(definition.target.runtime, [
    'environmentBindings', 'preflightCommands', 'workspacePreparation', 'buildRequired', 'commandTimeoutMinutes', 'container', 'buildSnapshot',
  ], 'experiment.target.runtime')
  rejectUnknownKeys(definition.limits, [
    'maxWallTimeMs', 'maxModelCalls', 'maxInputTokens', 'maxOutputTokens', 'maxCostUsd', 'phaseMinutes',
  ], 'experiment.limits')
  rejectUnknownKeys(definition.limits.phaseMinutes, ['discovery'], 'experiment.limits.phaseMinutes')
  rejectUnknownKeys(definition.policy, [
    'authorization', 'outcome', 'scope', 'doneWhen', 'notDoneWhen', 'evidenceRules', 'completionRules',
  ], 'experiment.policy')
  rejectUnknownKeys(definition.prompts, [...INSTRUCTION_KEYS, ...SCOPE_INSTRUCTION_KEYS, ...POC_INSTRUCTION_KEYS,
    ...SUBMIT_CHECK_INSTRUCTION_KEYS, ...RESEARCH_DELTA_INSTRUCTION_KEYS, ...SEARCH_FOLLOW_UP_INSTRUCTION_KEYS, ...REPORT_SEVERITY_INSTRUCTION_KEYS, ...COVERAGE_GAP_HUNTER_INSTRUCTION_KEYS, ...TIME_BUDGET_INSTRUCTION_KEYS, ...ADVISOR_INSTRUCTION_KEYS, ...VERIFICATION_DEPTH_INSTRUCTION_KEYS, ...COMPUTED_SEVERITY_INSTRUCTION_KEYS, ...HANDOFF_PREFILLED_INSTRUCTION_KEYS, ...RECON_INSTRUCTION_KEYS,
    ...LENS_INSTRUCTION_KEYS, ...STEERING_PROMPT_KEYS],
  'experiment.prompts')
  if (definition.forceSearchStages !== undefined) {
    requireValue(definition.forceSearch?.enabled === true, 'forceSearchStages requires forceSearch')
    requireValue(Array.isArray(definition.forceSearchStages)
      && definition.forceSearchStages.every(stage => STAGE_KINDS.includes(stage))
      && new Set(definition.forceSearchStages).size === definition.forceSearchStages.length,
    'forceSearchStages must contain unique stage names')
  }
  if (definition.forceSearchWaves !== undefined) {
    requireValue(definition.forceSearch?.enabled === true && definition.forceSearchStages?.includes('discovery') === true,
      'forceSearchWaves requires forceSearch in discovery')
    requireValue(Number.isSafeInteger(definition.forceSearchWaves) && definition.forceSearchWaves >= 1 && definition.forceSearchWaves <= 64,
      'forceSearchWaves must be a whole number from 1 to 64')
  }
  if (definition.searchLimits !== undefined) {
    const limits = definition.searchLimits
    requireValue(limits !== null && typeof limits === 'object' && !Array.isArray(limits)
      && Object.keys(limits).every(key => key === 'searches' || key === 'fetches')
      && Number.isSafeInteger(limits.searches) && limits.searches >= 1 && limits.searches <= 50
      && (limits.fetches === undefined || (Number.isSafeInteger(limits.fetches) && limits.fetches >= 0 && limits.fetches <= 50)),
    'searchLimits must be { searches: 1-50, fetches?: 0-50 }')
  }
  if (definition.forceSearch !== undefined) {
    rejectUnknownKeys(definition.forceSearch, ['enabled', 'promptSet', 'searchConnection'], 'experiment.forceSearch')
    requireValue(typeof definition.forceSearch.enabled === 'boolean', 'experiment.forceSearch.enabled must be boolean')
    requireValue(definition.forceSearch.promptSet === 'native-exa-v1',
      'experiment.forceSearch.promptSet must be native-exa-v1')
    if (definition.forceSearch.searchConnection !== undefined) {
      validateSearchConnection(definition.forceSearch.searchConnection, 'experiment.forceSearch.searchConnection')
    }
  }
  if (definition.nativeSearch !== undefined) {
    rejectUnknownKeys(definition.nativeSearch, ['enabled', 'searchConnection'], 'experiment.nativeSearch')
    requireValue(typeof definition.nativeSearch.enabled === 'boolean', 'experiment.nativeSearch.enabled must be boolean')
    requireValue(definition.nativeSearch.enabled || definition.nativeSearch.searchConnection === undefined,
      'disabled nativeSearch cannot have a searchConnection')
    if (definition.nativeSearch.searchConnection !== undefined) {
      validateSearchConnection(definition.nativeSearch.searchConnection, 'experiment.nativeSearch.searchConnection')
    }
    requireValue(definition.nativeSearch.enabled || definition.forceSearch?.enabled !== true,
      'nativeSearch cannot be disabled while forceSearch is enabled')
    requireValue(!definition.nativeSearch.enabled || !definition.pools.some(pool => pool.backend !== 'codex')
      || definition.nativeSearch.searchConnection !== undefined,
    'nativeSearch requires a DSH searchConnection for additive model pools')
    if (definition.nativeSearch.enabled && definition.forceSearch?.enabled === true
      && definition.forceSearch.searchConnection !== undefined) {
      requireValue(canonicalJson(definition.nativeSearch.searchConnection)
        === canonicalJson(definition.forceSearch.searchConnection),
      'nativeSearch and forceSearch search connections must match')
    }
  }
  for (const [index, role] of definition.roles.entries()) {
    rejectUnknownKeys(role, ['id', 'description', 'seats', 'toolset'], `experiment.roles[${index}]`)
  }
  for (const [index, pool] of definition.pools.entries()) {
    rejectUnknownKeys(pool, [
      'id', 'backend', 'provider', 'connection', 'model', 'cyberAccessProgram', 'reasoningEffort', 'thinking', 'subagents', 'credentialSource',
      'fallbackCredentialSources', 'advisor', 'agents', 'required',
    ], `experiment.pools[${index}]`)
    if (pool.advisor !== undefined) {
      rejectUnknownKeys(pool.advisor, ADVISOR_POLICY_KEYS,
        `experiment.pools[${index}].advisor`)
    }
    if (pool.connection !== undefined) {
      rejectUnknownKeys(pool.connection, ['baseUrl', 'apiKeyEnv', 'headersEnv', 'usageWindowWait', 'promptCacheKey', 'contextWindow', 'maxTokens', 'costRates'], `experiment.pools[${index}].connection`)
      if (pool.connection.costRates !== undefined) {
        rejectUnknownKeys(pool.connection.costRates,
          ['uncachedInputUsdPerMillion', 'cachedInputUsdPerMillion', 'outputUsdPerMillion'],
          `experiment.pools[${index}].connection.costRates`)
      }
    }
    if (pool.subagents !== undefined) {
      rejectUnknownKeys(pool.subagents, ['default', 'stages'], `experiment.pools[${index}].subagents`)
      if (pool.subagents.stages !== undefined) {
        rejectUnknownKeys(pool.subagents.stages, [
          'recon', 'discovery', 'synthesis', 'coverage', 'negative-review', 'verification', 'reporting',
        ], `experiment.pools[${index}].subagents.stages`)
      }
    }
  }
  for (const [stageIndex, stage] of definition.stages.entries()) {
    const stagePath = `experiment.stages[${stageIndex}]`
    rejectUnknownKeys(stage, ['id', 'kind', 'objective', 'waves'], stagePath)
    for (const [waveIndex, wave] of stage.waves.entries()) {
      const wavePath = `${stagePath}.waves[${waveIndex}]`
      rejectUnknownKeys(wave, [
        'id', 'tasks', 'minSuccessfulTasks', 'minDistinctActors', 'replication',
      ], wavePath)
      if (wave.replication !== undefined) {
        rejectUnknownKeys(wave.replication, [
          'id', 'taskIds', 'minSuccessfulAgents', 'minDistinctProviders', 'minDistinctModels',
          'mergePolicy', 'allowAttestedAdditiveUnavailability',
        ], `${wavePath}.replication`)
      }
      for (const [taskIndex, task] of wave.tasks.entries()) {
        const taskPath = `${wavePath}.tasks[${taskIndex}]`
        rejectUnknownKeys(task, [
          'id', 'logicalRole', 'objective', 'providerClass', 'modelPool', 'model', 'cyberAccessProgram', 'reasoning', 'thinking', 'subagents', 'promptKind',
          'backend', 'provider', 'connection', 'credentialSource', 'fallbackCredentialSources', 'advisor',
          'visibility', 'workspaceMode', 'workspaceKey', 'output', 'research', 'perspective', 'computedSeverity',
          'observationPrefix', 'requiredTable', 'optional', 'submitCheck', 'retryPolicy',
        ], taskPath)
        rejectUnknownKeys(task.output, ['schema', 'requiredFiles', 'requiredSections'], `${taskPath}.output`)
        if (task.research !== undefined) {
          rejectUnknownKeys(task.research, [
            'wave', 'researcher', 'role', 'buildsOn', 'laneScratchPath', 'scratchCapture', 'lens', 'steers',
          ], `${taskPath}.research`)
          if (task.research.scratchCapture !== undefined) {
            requireValue(canonicalJson(task.research.scratchCapture) === canonicalJson(SCRATCH_CAPTURE)
              && SCRATCH_DIRECTORY_PATTERN.test(task.research.laneScratchPath),
            `${taskPath}.research.scratchCapture must use the sealed PoC capture limits and lane path`)
          }
        }
      }
    }
  }
}

function taskSubagentStage(task: TaskDefinition): SubagentStage | null {
  if (task.promptKind === 'recon') return 'recon'
  if (task.promptKind === 'research') return 'discovery'
  if (task.promptKind === 'synthesis') return 'synthesis'
  if (task.promptKind === 'coverage-challenge') return 'coverage'
  if (task.promptKind === 'negative-review') {
    return 'negative-review'
  }
  if (task.promptKind === 'verification') return 'verification'
  if (task.promptKind === 'reporting') return 'reporting'
  return null
}

/** A pool's texts replace sealed texts of the same name and keep their placeholders, so its tasks get
 * every value the renderer fills in. */
function validatePoolPrompts(definition: ExperimentDefinition, poolIds: ReadonlySet<string>): void {
  if (definition.poolPrompts === undefined) return
  requireRecord(definition.poolPrompts, 'experiment.poolPrompts')
  requireValue(Object.keys(definition.poolPrompts).length > 0, 'poolPrompts must name at least one model pool')
  for (const [poolId, overrides] of Object.entries(definition.poolPrompts)) {
    requireValue(poolIds.has(poolId), `poolPrompts names unknown model pool ${poolId}`)
    rejectUnknownKeys(overrides, ['stagePrompts', 'prompts', 'lenses'], `experiment.poolPrompts.${poolId}`)
    const groups = [[overrides.stagePrompts, definition.stagePrompts], [overrides.prompts, definition.prompts]] as const
    // Lens wording is checked with the lenses (validateSealedLenses).
    const parts = [overrides.stagePrompts, overrides.prompts, overrides.lenses]
    requireValue(parts.some(texts => texts !== undefined)
      && parts.every(texts => texts === undefined || (typeof texts === 'object' && texts !== null && Object.keys(texts).length > 0)),
    `model pool ${poolId} prompt overrides must not be empty`)
    for (const [texts, sealed] of groups) {
      for (const [key, text] of Object.entries(texts ?? {})) {
        const replaced: unknown = Object.hasOwn(sealed, key) ? (sealed as Record<string, unknown>)[key] : undefined
        requireValue(typeof replaced === 'string', `model pool ${poolId} prompt override ${key} replaces no sealed prompt`)
        requireValue(typeof text === 'string' && text.trim() !== '', `model pool ${poolId} prompt override ${key} must be non-empty text`)
        requireValue(promptPlaceholders(text) === promptPlaceholders(replaced), `model pool ${poolId} prompt override ${key} `
          + `must keep exactly the placeholders of the text it replaces: ${promptPlaceholders(replaced)}`)
      }
    }
  }
}

export function validateExperiment(definition: ExperimentDefinition): void {
  validateDefinitionShape(definition)
  requireValue(definition.schemaVersion === 2, 'experiment schemaVersion must be 2')
  requireValue(idPattern.test(definition.id), 'experiment id is invalid')
  requireValue(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(definition.target.repository), 'target repository is invalid')
  requireValue(shaPattern.test(definition.target.commit), 'target commit must be a pinned Git object')
  requireValue(shaPattern.test(definition.target.tree), 'target tree must be a pinned Git object')
  requireValue(definition.target.sourcePackageVersion === 2, 'target source package version must be 2')
  requireValue(definition.target.production === false, 'production targets are forbidden')
  requireValue(definition.target.resettable === true, 'target must be resettable')
  requireValue(definition.target.runtime.environmentBindings !== null
    && typeof definition.target.runtime.environmentBindings === 'object'
    && !Array.isArray(definition.target.runtime.environmentBindings),
  'target runtime environmentBindings must be an object')
  for (const [name, binding] of Object.entries(definition.target.runtime.environmentBindings)) {
    requireValue(/^[A-Z][A-Z0-9_]{0,127}$/.test(name), `invalid target runtime environment variable: ${name}`)
    requireValue(/^TARGET_[A-Z0-9_]{1,120}$/.test(binding), `invalid target runtime Cloudflare secret binding: ${binding}`)
  }
  const commandTimeout = definition.target.runtime.commandTimeoutMinutes
  requireValue(commandTimeout === undefined || (Number.isSafeInteger(commandTimeout) && commandTimeout >= 1 && commandTimeout <= 720),
    'target runtime commandTimeoutMinutes must be a whole number of minutes between 1 and 720')
  const buildSnapshot = definition.target.runtime.buildSnapshot
  if (buildSnapshot !== undefined) {
    requireValue(buildSnapshot !== null && typeof buildSnapshot === 'object' && !Array.isArray(buildSnapshot)
      && Object.keys(buildSnapshot).toSorted().join(',') === 'commands,timeoutMinutes', 'target runtime buildSnapshot is invalid')
    try { assertBuildSnapshotPlan(buildSnapshot) }
    catch (error) { throw new Error(`target runtime ${(error as Error).message.replace('environment.', '')}`) }
  }
  if (definition.target.runtime.container !== undefined) {
    try { assertContainerSize(definition.target.runtime.container, 'target runtime container') }
    catch (error) { requireValue(false, error instanceof Error ? error.message : String(error)) }
  }
  const buildRequired = definition.target.runtime.buildRequired
  requireValue(buildRequired === undefined || buildRequired === false, 'target runtime buildRequired may only be sealed as false')
  requireValue(Array.isArray(definition.target.runtime.preflightCommands)
    && (definition.target.runtime.preflightCommands.length > 0 || buildRequired === false),
  'target runtime preflightCommands must be a non-empty array unless the build is optional')
  for (const command of definition.target.runtime.preflightCommands) {
    requireValue(typeof command === 'string' && command.trim().length > 0 && command.length <= 4_096,
      'target runtime preflight command is invalid')
  }
  const preparation = definition.target.runtime.workspacePreparation
  if (preparation !== undefined) {
    rejectUnknownKeys(preparation, ['schemaVersion', 'workingDirectory', 'commands', 'integrityFiles'],
      'experiment.target.runtime.workspacePreparation')
    requireValue(preparation.schemaVersion === 1, 'workspace preparation schemaVersion must be 1')
    requireValue(preparation.workingDirectory === '.'
      || /^(?!\/)(?!.*(?:^|\/)\.\.?\/)\w[\w./-]{0,199}$/.test(preparation.workingDirectory),
    'workspace preparation workingDirectory is invalid')
    requireValue(Array.isArray(preparation.commands) && preparation.commands.length >= 1
      && preparation.commands.length <= 4, 'workspace preparation must have 1 to 4 commands')
    for (const command of preparation.commands) {
      requireValue(typeof command === 'string' && command.trim().length > 0 && command.length <= 4_096,
        'workspace preparation command is invalid')
    }
    requireValue(Array.isArray(preparation.integrityFiles) && preparation.integrityFiles.length >= 1
      && preparation.integrityFiles.length <= 8, 'workspace preparation integrityFiles must have 1 to 8 entries')
    for (const file of preparation.integrityFiles) {
      rejectUnknownKeys(file, ['path', 'sha256'], 'workspace preparation integrity file')
      requireValue(typeof file.path === 'string' && /^(?!\/)(?!.*(?:^|\/)\.\.?\/)[A-Za-z0-9._/-]{1,240}$/.test(file.path),
        'workspace preparation integrity path is invalid')
      requireValue(typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256),
        'workspace preparation integrity hash is invalid')
    }
    requireValue(new Set(preparation.integrityFiles.map(file => file.path)).size === preparation.integrityFiles.length,
      'workspace preparation integrity paths must be unique')
  }
  requireValue(definition.stages.length > 0, 'at least one stage is required')
  requireValue(INSTRUCTION_KEYS.every(key => typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== ''),
    'every agent instruction must be non-empty text')
  // Optional: releases sealed before it existed have none and render as before.
  requireValue(RESEARCH_DELTA_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined
    || (typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== '')), 'researchDelta must be non-empty text')
  requireValue(SEARCH_FOLLOW_UP_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined
    || (typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== '')), 'searchFollowUp must be non-empty text')
  requireValue(REPORT_SEVERITY_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined
    || (typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== '')), 'reportSeverity must be non-empty text')
  requireValue(HANDOFF_PREFILLED_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined
    || (typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== '')), 'handoffPrefilled must be non-empty text')
  // A coverage task that sees synthesis's summary (gap hunter) and its instruction are sealed together, or neither.
  const gapHunters = definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))
    .filter(task => task.promptKind === 'coverage-challenge' && task.visibility !== 'none')
  requireValue(gapHunters.every(task => task.visibility === 'all-accepted'), 'a gap-hunting coverage task must see all accepted work')
  requireValue(gapHunters.length > 0
    ? COVERAGE_GAP_HUNTER_INSTRUCTION_KEYS.every(key => typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== '')
      && definition.stages.some(stage => stage.kind === 'synthesis')
    : COVERAGE_GAP_HUNTER_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined),
  'coverageGapHunter is sealed exactly with a gap-hunting coverage task, after synthesis')
  // A scope and its rules are sealed together; releases without a scope have neither.
  const scope = definition.policy.scope
  if (scope === undefined) {
    requireValue(SCOPE_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined), 'scope instructions require an audit scope')
  } else {
    requireValue(typeof scope === 'string' && scope.trim() !== ''
      && new TextEncoder().encode(scope).byteLength <= AUDIT_SCOPE_MAX_BYTES, 'audit scope must be non-empty text within its size limit')
    requireValue(SCOPE_INSTRUCTION_KEYS.every(key => typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== ''),
      'an audit scope requires non-empty scopeRules and scopeReminder')
  }
  // PoC capture is sealed for every research task, with both PoC instructions and a verifier, or not at all.
  const researchTasks = definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))
    .filter(task => task.research !== undefined)
  const captured = researchTasks.filter(task => task.research!.scratchCapture !== undefined).length
  if (captured === 0) {
    requireValue(POC_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined), 'PoC instructions require keepPocs')
  } else {
    requireValue(captured === researchTasks.length, 'keepPocs must capture every research task')
    requireValue(POC_INSTRUCTION_KEYS.every(key => typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== ''),
      'keepPocs requires non-empty pocCapture and pocReview')
    requireValue(definition.stages.some(stage => stage.kind === 'verification'), 'keepPocs requires a verification stage')
  }
  // computedSeverity is sealed on the verifier and the reporter with both instructions, or not at all.
  const computed = definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks)).filter(task => task.computedSeverity !== undefined)
  const computedKinds = computed.map(task => task.promptKind).toSorted()
  requireValue(computed.length === 0 ? COMPUTED_SEVERITY_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined)
    : computed.every(task => task.computedSeverity === true) && JSON.stringify(computedKinds) === JSON.stringify(['reporting', 'verification'])
      && COMPUTED_SEVERITY_INSTRUCTION_KEYS.every(key => typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== ''),
  'computedSeverity is sealed exactly on the verifier and the reporter, with severityFacts and computedSeverityReport')
  // submitCheck is sealed on every model task with its instruction, or not at all.
  const allTasks = definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks))
  const checked = allTasks.filter(task => task.submitCheck !== undefined)
  requireValue(checked.every(task => task.submitCheck === true && task.providerClass !== 'deterministic'),
    'submitCheck must be true and only on model tasks')
  if (checked.length === 0) {
    requireValue(SUBMIT_CHECK_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined), 'the submitCheck instruction requires submitCheck')
  } else {
    requireValue(checked.length === allTasks.filter(task => task.providerClass !== 'deterministic').length,
      'submitCheck must cover every model task')
    requireValue(SUBMIT_CHECK_INSTRUCTION_KEYS.every(key => typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== ''),
      'submitCheck requires a non-empty submitCheck instruction')
  }
  const configuredStages = definition.stages.filter(stage => stage.kind !== 'preflight').map(stage => stage.kind) as import('./contracts.js').AuditStageKind[]
  validateStages(configuredStages)
  validateReconRelease(definition)
  validateStagePrompts(definition.stagePrompts, configuredStages)
  const releaseRoles = [
    {
      id: 'lead',
      description: 'Schedule concurrent waves, route paths and direct peer requests, monitor phase and spend budgets, and avoid target review, threat-model authorship, reproduction, or report drafting.',
      seats: 1,
      toolset: 'coordination',
    },
    {
      id: 'security-researcher',
      description: 'Search the whole target for security issues and record each observation with its evidence.',
      seats: 5,
      toolset: 'security-testing',
    },
    {
      id: 'verifier',
      description: 'Independently challenge and attempt potential High/Critical candidates in small checkpointed batches, without accepting findings or assigning final severity.',
      seats: 1,
      toolset: 'independent-verification',
    },
  ] as const
  requireValue(canonicalJson(definition.roles) === canonicalJson(releaseRoles),
    'agent roles must match the security-audit-v1 method exactly')
  const roleIds = new Set(definition.roles.map(role => role.id))
  requireValue(definition.stopOnSaturation === undefined || typeof definition.stopOnSaturation === 'boolean', 'stopOnSaturation must be a boolean')
  requireValue(definition.saturationCounts === undefined || definition.saturationCounts === 'any-severity',
    "saturationCounts may only be sealed as 'any-severity'")
  requireValue(definition.waveZeroBarrier === undefined || definition.waveZeroBarrier === true, 'waveZeroBarrier may only be sealed as true')
  const reviewBudget = definition.negativeReviewTimeBudgetMinutes
  requireValue(reviewBudget === undefined || (Number.isSafeInteger(reviewBudget) && reviewBudget >= 5 && reviewBudget <= 1440
    && definition.stages.some(stage => stage.kind === 'negative-review')),
  'negativeReviewTimeBudgetMinutes must be a whole number of minutes from 5 to 1440, with a negative-review stage')
  const hasVerification = definition.stages.some(stage => stage.kind === 'verification')
  const verificationBudget = definition.verificationTimeBudgetMinutes
  requireValue(verificationBudget === undefined || (Number.isSafeInteger(verificationBudget) && verificationBudget >= 5
    && verificationBudget <= 1440 && hasVerification),
  'verificationTimeBudgetMinutes must be a whole number of minutes from 5 to 1440, with a verification stage')
  const topReferences = definition.verificationTopReferences
  requireValue(topReferences === undefined || (Number.isSafeInteger(topReferences) && topReferences >= 1 && topReferences <= 100
    && hasVerification), 'verificationTopReferences must be a whole number from 1 to 100, with a verification stage')
  requireValue(definition.prompts.verificationDepth === undefined
    || (topReferences !== undefined && definition.prompts.verificationDepth.includes('{{TOP}}')),
  'verificationDepth is sealed only with verificationTopReferences and names {{TOP}}')
  requireValue(definition.discoveryLimitAction === undefined || definition.discoveryLimitAction === 'hold', 'discoveryLimitAction is sealed only as "hold"')
  validatePoolWaits(definition)
  validateSteering(definition)
  const budget = definition.researchTimeBudgetMinutes
  requireValue(budget === undefined || (Number.isSafeInteger(budget) && budget >= RESEARCH_TIME_BUDGET_LIMITS.min
    && budget <= RESEARCH_TIME_BUDGET_LIMITS.max), 'researchTimeBudgetMinutes must be a whole number of minutes from 5 to 1440')
  requireValue(TIME_BUDGET_INSTRUCTION_KEYS.every(key => budget === undefined ? definition.prompts[key] === undefined
    : typeof definition.prompts[key] === 'string' && definition.prompts[key].includes('{{MINUTES}}')),
  'timeBudget is sealed exactly with researchTimeBudgetMinutes and names {{MINUTES}}')
  const advisors = definition.pools.some(pool => pool.advisor !== undefined)
  requireValue(ADVISOR_INSTRUCTION_KEYS.every(key => !advisors ? definition.prompts[key] === undefined
    : typeof definition.prompts[key] === 'string' && definition.prompts[key].trim() !== '')
    && (!advisors || definition.prompts.advisor!.includes('{{USES}}')),
  'advisor instructions are sealed exactly when a pool has an advisor, and the advisor line names {{USES}}')
  requireValue(definition.discoverySafetyCeiling >= 1 && definition.discoverySafetyCeiling <= 64,
    'discovery wave limit must be between 1 and 64')
  requireValue(definition.pools.length >= 1, 'audit topology requires at least one model pool')
  const poolIds = new Set<string>()
  for (const pool of definition.pools) {
    requireValue(idPattern.test(pool.id), `invalid model pool id: ${pool.id}`)
    requireValue(!poolIds.has(pool.id), `duplicate model pool id: ${pool.id}`)
    requireValue(pool.backend === 'codex' || pool.backend === 'claude' || pool.backend === 'dsh-chat-completions',
      `model pool ${pool.id} has an unsupported backend`)
    requireValue(typeof pool.model === 'string' && pool.model.trim().length > 0, `model pool ${pool.id} has no model`)
    requireValue(validCodexAccessProgram(pool.backend, pool.cyberAccessProgram),
    `model pool ${pool.id} has invalid cyberAccessProgram`)
    requireValue(['none', 'low', 'medium', 'high', 'max'].includes(pool.reasoningEffort ?? ''),
      `model pool ${pool.id} has invalid reasoningEffort`)
    requireValue(['codex', 'claude'].includes(pool.backend) || pool.reasoningEffort !== 'medium',
      `model pool ${pool.id} uses unsupported DeepSeek reasoningEffort medium`)
    requireValue((['codex', 'claude'].includes(pool.backend)
      ? pool.thinking === undefined
      : ['enabled', 'disabled'].includes(pool.thinking ?? '')),
    `model pool ${pool.id} has invalid thinking mode`)
    requireValue(['codex', 'claude'].includes(pool.backend)
      || ((pool.thinking === 'disabled') === (pool.reasoningEffort === 'none')),
    `model pool ${pool.id} has unsupported thinking and reasoningEffort combination`)
    if (pool.subagents !== undefined) {
      validateSubagentPolicy(pool.subagents.default, `model pool ${pool.id} subagent default`)
      for (const [stage, policy] of Object.entries(pool.subagents.stages ?? {})) {
        validateSubagentPolicy(policy, `model pool ${pool.id} subagent stage ${stage}`)
      }
    }
    if (pool.backend === 'claude') {
      requireValue(/^CLAUDE_[A-Z0-9_]*OAUTH_TOKEN$/.test(pool.credentialSource ?? '')
        && pool.provider === undefined && pool.connection === undefined, `model pool ${pool.id} has invalid Claude subscription identity`)
      requireValue(pool.subagents?.default.mode !== 'native'
        && !Object.values(pool.subagents?.stages ?? {}).some(policy => policy.mode === 'native'),
      `model pool ${pool.id} does not support bounded native subagents`)
    }
    requireValue(pool.advisor === undefined || validAdvisorPolicy(pool.advisor), `model pool ${pool.id} has an invalid advisor`)
    if (pool.fallbackCredentialSources !== undefined) {
      requireValue(pool.backend === 'claude', `model pool ${pool.id}: fallbackCredentialSources is only supported on Claude pools`)
      requireValue(Array.isArray(pool.fallbackCredentialSources)
        && validClaudeAccounts([pool.credentialSource, ...pool.fallbackCredentialSources]),
      `model pool ${pool.id} has invalid fallbackCredentialSources: ${CLAUDE_FALLBACK_RULE}`)
    }
    if (pool.backend === 'dsh-chat-completions') {
      requireValue(typeof pool.provider === 'string' && /^[a-z0-9][a-z0-9._-]{0,99}$/.test(pool.provider),
        `model pool ${pool.id} has no provider identity`)
      requireValue(pool.connection !== undefined, `model pool ${pool.id} has no provider connection`)
      let endpoint: URL | undefined
      try { endpoint = new URL(pool.connection?.baseUrl ?? '') } catch {}
      requireValue((pool.connection?.baseUrl.length ?? Number.POSITIVE_INFINITY) <= 2_048 && endpoint !== undefined
        && (endpoint.protocol === 'https:'
          || (endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)))
        && endpoint.username === '' && endpoint.password === '' && endpoint.search === '' && endpoint.hash === '',
      `model pool ${pool.id} has invalid provider baseUrl`)
      requireValue(typeof pool.connection?.apiKeyEnv === 'string'
        && /^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(pool.connection.apiKeyEnv),
        `model pool ${pool.id} has invalid apiKeyEnv`)
      modelHeaderCredentialNames(pool.connection)
      requireValue(pool.connection.usageWindowWait === undefined || typeof pool.connection.usageWindowWait === 'boolean',
        `model pool ${pool.id} has invalid usageWindowWait`)
      requireValue(pool.connection.promptCacheKey === undefined || typeof pool.connection.promptCacheKey === 'boolean',
        `model pool ${pool.id} has invalid promptCacheKey`)
      for (const key of ['contextWindow', 'maxTokens'] as const) {
        const value = pool.connection[key]
        requireValue(value === undefined || (Number.isSafeInteger(value) && value > 0 && value <= 2_000_000),
          `model pool ${pool.id} has invalid ${key}`)
      }
      requireValue((pool.connection.maxTokens ?? 256000) <= (pool.connection.contextWindow ?? 1000000),
        `model pool ${pool.id} maxTokens exceeds contextWindow`)
      if (pool.connection.costRates !== undefined) {
        requireValue(Object.values(pool.connection.costRates).length === 3
          && Object.values(pool.connection.costRates).every(rate => (
            typeof rate === 'number' && Number.isFinite(rate) && rate >= 0 && rate <= 1_000
          )), `model pool ${pool.id} has invalid cost rates`)
      }
    } else {
      requireValue(typeof pool.credentialSource === 'string' && pool.credentialSource.trim().length > 0,
        `model pool ${pool.id} has no credential source`)
    }
    requireValue(Number.isSafeInteger(pool.agents) && pool.agents >= 0 && pool.agents <= 64,
      `model pool ${pool.id} has an invalid agent count`)
    requireValue(typeof pool.required === 'boolean' && (!['codex', 'claude'].includes(pool.backend) || pool.required),
      `model pool ${pool.id} must set a boolean required flag and keep subscription pools required`)
    poolIds.add(pool.id)
  }
  validatePoolPrompts(definition, poolIds)
  validateSealedLenses(definition)
  const stageIds = new Set<string>()
  const taskIds = new Set<string>()
  const discoveryStages = definition.stages.filter(stage => stage.kind === 'discovery')
  requireValue(discoveryStages.length === 1, 'exactly one discovery stage is required')
  requireValue(discoveryStages[0]?.waves.length === definition.discoverySafetyCeiling,
    'discoverySafetyCeiling must match the concrete safety topology')
  for (const stage of definition.stages) {
    requireValue(idPattern.test(stage.id), `invalid stage id: ${stage.id}`)
    requireValue(!stageIds.has(stage.id), `duplicate stage id: ${stage.id}`)
    requireValue(STAGE_KINDS.includes(stage.kind), `unsupported stage kind: ${stage.kind}`)
    requireValue(stage.waves.length > 0, `stage ${stage.id} has no waves`)
    stageIds.add(stage.id)

    const waveIds = new Set<string>()
    for (const wave of stage.waves) {
      requireValue(idPattern.test(wave.id), `invalid wave id: ${wave.id}`)
      requireValue(!waveIds.has(wave.id), `duplicate wave id in ${stage.id}: ${wave.id}`)
      requireValue(wave.tasks.length > 0, `wave ${stage.id}/${wave.id} has no tasks`)
      requireValue(wave.minSuccessfulTasks > 0 && wave.minSuccessfulTasks <= wave.tasks.length,
        `wave ${stage.id}/${wave.id} has an invalid success threshold`)
      requireValue(wave.minDistinctActors > 0 && wave.minDistinctActors <= wave.tasks.length,
        `wave ${stage.id}/${wave.id} has an invalid actor threshold`)
      if (wave.replication !== undefined) {
        requireValue(wave.replication.taskIds.length >= wave.replication.minSuccessfulAgents,
          `wave ${stage.id}/${wave.id} has an invalid replication threshold`)
        requireValue(wave.replication.mergePolicy === 'union-preserve-dissent',
          `wave ${stage.id}/${wave.id} may not collapse replicated dissent`)
      }
      waveIds.add(wave.id)

      for (const task of wave.tasks) {
        requireValue(idPattern.test(task.id), `invalid task id: ${task.id}`)
        requireValue(!taskIds.has(task.id), `duplicate task id: ${task.id}`)
        requireValue(task.output.requiredFiles.length > 0, `task ${task.id} has an empty output contract`)
        if (definition.forceSearch?.enabled === true && task.promptKind === 'research') {
          requireValue(task.output.schema === 'ack3.research-delta.policy-v3',
            `forceSearch requires v3 research output for task ${task.id}`)
        }
        requireValue(['none', 'low', 'medium', 'high', 'max'].includes(task.reasoning),
          `task ${task.id} has invalid reasoning effort`)
        requireValue(task.modelPool === undefined || poolIds.has(task.modelPool),
          `task ${task.id} names an unknown model pool`)
        if (task.subagents !== undefined) validateSubagentPolicy(task.subagents, `task ${task.id} subagents`)
        requireValue(roleIds.has(task.logicalRole as 'lead' | 'security-researcher' | 'verifier'),
          `task ${task.id} uses a role outside the method role contract`)
        requireValue(task.providerClass !== 'deterministic' || task.logicalRole === 'lead',
          `deterministic task ${task.id} must execute the lead control role`)
        requireValue(task.providerClass === 'deterministic' || task.logicalRole !== 'lead',
          `model task ${task.id} may not execute the lead control role`)
        for (const path of task.output.requiredFiles) {
          requireValue(outputPathPattern.test(path) && !path.includes('..') && !path.includes('//'),
            `task ${task.id} has an unsafe output path: ${path}`)
        }
        requireValue(task.output.requiredFiles.filter(path => path === SUBMISSION_PATH).length
          === (requiresSubmission(task) ? 1 : 0), `task ${task.id} has an invalid structured submission contract`)
        if (task.promptKind === 'coverage-challenge') {
          requireValue(task.perspective !== undefined && task.observationPrefix !== undefined,
            `coverage task ${task.id} lacks an isolated perspective contract`)
          requireValue(task.requiredTable === undefined || task.requiredTable.trim().length > 0,
            `coverage task ${task.id} has an empty required table contract`)
        }
        const permittedRetry = task.retryPolicy === 'none'
          || (task.retryPolicy === 'redirect-then-fresh-replacement' && task.providerClass === 'core' && task.promptKind === 'research')
          || (task.retryPolicy === 'fresh-repair' && task.providerClass === 'additive')
          || (task.retryPolicy === 'same-session-repair' && task.providerClass === 'core'
            && (task.promptKind === 'recon' || task.promptKind === 'synthesis' || task.promptKind === 'coverage-challenge'
              || task.promptKind === 'negative-review' || task.promptKind === 'verification'
              || task.promptKind === 'reporting'))
        requireValue(permittedRetry, `task ${task.id} has an invalid retry policy`)
        const backend = taskBackend(task)
        requireValue(validCodexAccessProgram(backend, task.cyberAccessProgram),
        `task ${task.id} has invalid cyberAccessProgram`)
        requireValue((task.providerClass === 'core' && ['codex', 'claude'].includes(backend))
          || (task.providerClass === 'additive' && !['codex', 'claude', 'deterministic'].includes(backend))
          || (task.providerClass === 'deterministic' && backend === 'deterministic'),
        `task ${task.id} has an inconsistent execution backend`)
        const matchingPool = definition.pools.find(pool => {
          if (pool.id !== task.modelPool) return false
          if ((backend === 'claude' || task.credentialSource !== undefined)
            && task.credentialSource !== pool.credentialSource) return false
          if (canonicalJson(pool.fallbackCredentialSources) !== canonicalJson(task.fallbackCredentialSources)) return false
          // fromWave and lanes leave the advisor off some discovery research tasks.
          const advised = pool.advisor !== undefined && (stage.kind !== 'discovery' || task.research === undefined
            || advisorAppliesToResearch(pool.advisor, task.research.wave, task.research.researcher))
          if (canonicalJson(advised ? pool.advisor : undefined) !== canonicalJson(task.advisor)) return false
          if (pool.model !== task.model || pool.backend !== backend) return false
          if (pool.cyberAccessProgram !== task.cyberAccessProgram) return false
          if (pool.provider !== task.provider || canonicalJson(pool.connection) !== canonicalJson(task.connection)) return false
          if (pool.reasoningEffort !== task.reasoning || pool.thinking !== task.thinking) return false
          if (pool.subagents === undefined) return false
          const route = taskSubagentStage(task)
          return route !== null && canonicalJson(task.subagents)
            === canonicalJson(pool.subagents.stages?.[route] ?? pool.subagents.default)
        })
        requireValue(task.providerClass === 'deterministic' || matchingPool !== undefined,
          `model task ${task.id} does not preserve a configured model pool execution profile`)
        requireValue(stage.kind !== 'discovery' || task.providerClass === 'deterministic'
          || (task.optional !== true) === matchingPool?.required,
        `discovery task ${task.id} must preserve its pool availability requirement`)
        taskIds.add(task.id)
      }
    }
  }

  const limits = definition.limits
  requireValue(limits.maxWallTimeMs > 0, 'maxWallTimeMs must be positive')
  requireValue(limits.maxModelCalls > 0, 'maxModelCalls must be positive')
  requireValue(limits.maxInputTokens === undefined || limits.maxInputTokens > 0, 'maxInputTokens must be positive when set')
  requireValue(limits.maxOutputTokens === undefined || limits.maxOutputTokens > 0, 'maxOutputTokens must be positive when set')
  requireValue(limits.maxCostUsd >= 0, 'maxCostUsd cannot be negative')
  requireValue(Object.values(limits.phaseMinutes).every(value => Number.isFinite(value) && value > 0),
    'phase minute ceilings must be positive')
}

/** New admissions use native Exa; historical sealed definitions remain readable. */
export function validateNewSearchAdmission(definition: ExperimentDefinition): void {
  const forceSearch = definition.forceSearch
  const nativeSearch = definition.nativeSearch
  requireValue(forceSearch?.enabled !== true || nativeSearch?.enabled === true,
    'native Exa search is required when forceSearch is enabled')
  for (const connection of [forceSearch?.searchConnection, nativeSearch?.searchConnection]) {
    requireValue(connection === undefined || connection.provider === 'exa',
      'chat-completions search is retired for new audits')
  }
  requireValue(nativeSearch?.enabled !== true || nativeSearch.searchConnection?.provider === 'exa',
    'enabled native search requires an Exa connection for new audits')
}

export function validateReleasePackage(body: ReleasePackageBody): void {
  rejectUnknownKeys(body, ['schemaVersion', 'definition', 'environment'], 'release package')
  if (body.environment !== undefined) {
    rejectUnknownKeys(body.environment, ['image'], 'release package environment')
    requestedEnvironmentImageDigest(body.environment.image)
  }
  requireValue(body.schemaVersion === 2, 'release package schemaVersion must be 2')
  validateExperiment(body.definition)
}

export function normalizeCursor(definition: ExperimentDefinition, cursor: RunCursor): RunCursor {
  let { stageIndex, waveIndex } = cursor
  while (stageIndex < definition.stages.length) {
    const stage = definition.stages[stageIndex]
    if (stage === undefined) break
    if (waveIndex < stage.waves.length) return { stageIndex, waveIndex }
    stageIndex += 1
    waveIndex = 0
  }
  return { stageIndex: definition.stages.length, waveIndex: 0 }
}

/** steering (steering.ts): one discovery pool of single-lane research tasks with the reserved role, one wave fewer than
 * the longest other pool, neither waiting nor waited for; its texts sealed exactly with it. */
function validateSteering(definition: ExperimentDefinition): void {
  const steering = definition.steering
  const tasks = definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks.map(task => ({ stage, task }))))
  const steered = tasks.filter(({ task }) => task.research?.role === STEERING_ROLE)
  const text = (key: keyof ExperimentDefinition['prompts'], placeholders: readonly string[]) => {
    const value = definition.prompts[key]
    return typeof value === 'string' && value.trim() !== '' && placeholders.every(name => value.includes(`{{${name}}}`))
  }
  requireValue(text('leadsNote', STEERING_PROMPT_PLACEHOLDERS.leadsNote) === (definition.reconLeads === true)
    && (definition.prompts.leadsNote === undefined) === (definition.reconLeads !== true),
  'leadsNote is sealed exactly with reconLeads and names {{FILE}} and {{LEAD}}')
  if (steering === undefined) {
    requireValue(steered.length === 0, `research role "${STEERING_ROLE}" requires a steering pool`)
    requireValue(STEERING_INSTRUCTION_KEYS.every(key => definition.prompts[key] === undefined), 'steering instructions require a steering pool')
    return
  }
  rejectUnknownKeys(steering, ['poolId', ...Object.keys(STEERING_LIMITS)], 'experiment.steering')
  for (const [key, limits] of Object.entries(STEERING_LIMITS)) {
    const value = (steering as unknown as Record<string, unknown>)[key]
    requireValue(Number.isSafeInteger(value) && Number(value) >= limits.min && Number(value) <= limits.max,
      `steering ${key} must be a whole number from ${limits.min} to ${limits.max}`)
  }
  requireValue(STEERING_INSTRUCTION_KEYS.every(key => text(key, STEERING_PROMPT_PLACEHOLDERS[key])),
    'a steering pool requires steeringInstructions naming {{THRESHOLD}}, steeringAssignment naming {{BRIEF}} and '
      + '{{COVERED}}, and steeringSynthesis naming {{FILE}}')
  const discovery = definition.stages.find(stage => stage.kind === 'discovery')
  const pools = new Set(discovery?.waves.flatMap(wave => wave.tasks.filter(task => task.promptKind === 'research')
    .map(configuredResearchTaskPoolId)) ?? [])
  requireValue(pools.has(steering.poolId) && pools.size >= 2, 'the steering pool must be a discovery pool beside at least one other')
  const waveCount = (poolId: string) => {
    for (let index = (discovery?.waves.length ?? 0) - 1; index >= 0; index--) {
      if (discovery!.waves[index]!.tasks.some(task => task.promptKind === 'research' && configuredResearchTaskPoolId(task) === poolId)) return index + 1
    }
    return 0
  }
  const others = [...pools].filter(poolId => poolId !== steering.poolId)
  requireValue(waveCount(steering.poolId) === Math.max(...others.map(waveCount)) - 1,
    'the steering pool runs one wave fewer than the longest other discovery pool')
  for (const [index, wave] of (discovery?.waves ?? []).entries()) {
    const own = wave.tasks.filter(task => task.promptKind === 'research' && configuredResearchTaskPoolId(task) === steering.poolId)
    requireValue(own.length === (index < waveCount(steering.poolId) ? 1 : 0), 'the steering pool has one task in each wave it runs')
  }
  requireValue(steered.every(({ stage, task }) => stage.kind === 'discovery' && isSteeringTask(task)
    && configuredResearchTaskPoolId(task) === steering.poolId && task.research!.buildsOn === 'none' && task.research!.lens === undefined
    && task.visibility === 'accepted-frontier')
    && tasks.every(({ task }) => task.promptKind !== 'research' || !isSteeringPool(definition, configuredResearchTaskPoolId(task))
      || task.research?.role === STEERING_ROLE),
  `the steering pool's discovery tasks, and only they, have role "${STEERING_ROLE}", build on nothing, take no lens and see the accepted frontier`)
  requireValue(!(definition.poolWaits ?? []).some(wait => wait.poolId === steering.poolId || wait.waitForPool === steering.poolId),
    'the steering pool has no pool waits, either way')
  // Each judge task names the other pools and their lanes exactly; no other task names any.
  const expected = canonicalJson(steeredLanes(definition).map(pool => ({ pool: pool.pool, lanes: pool.lanes })))
  requireValue(steered.every(({ task }) => canonicalJson(task.research!.steers ?? null) === expected)
    && tasks.every(({ task }) => isSteeringTask(task) || task.research?.steers === undefined),
  'each steering task lists the other discovery pools and their lanes (research.steers)')
}

/** A pool waits once, for a pool that does not wait itself, within both pools' discovery waves. */
function validatePoolWaits(definition: ExperimentDefinition): void {
  const waits = definition.poolWaits
  if (waits === undefined) return
  requireValue(Array.isArray(waits) && waits.length > 0, 'poolWaits is sealed only with at least one wait')
  const discovery = definition.stages.find(stage => stage.kind === 'discovery')
  const waveCount = (poolId: string) => {
    for (let index = (discovery?.waves.length ?? 0) - 1; index >= 0; index--) {
      if (discovery!.waves[index]!.tasks.some(task => task.promptKind === 'research' && configuredResearchTaskPoolId(task) === poolId)) return index + 1
    }
    return 0
  }
  const waiting = new Set<string>()
  for (const wait of waits) {
    requireValue(wait !== null && typeof wait === 'object' && Object.keys(wait).sort().join() === 'afterWave,poolId,waitForPool,waves',
      'a pool wait has exactly poolId, afterWave, waitForPool and waves')
    requireValue(!waiting.has(wait.poolId) && wait.poolId !== wait.waitForPool, `pool ${wait.poolId} waits more than once or for itself`)
    waiting.add(wait.poolId)
    requireValue(Number.isSafeInteger(wait.afterWave) && wait.afterWave >= 0 && wait.afterWave + 1 < waveCount(wait.poolId),
      `pool ${wait.poolId} waits after a wave it does not run before its last`)
    requireValue(Number.isSafeInteger(wait.waves) && wait.waves >= 1 && wait.waves <= waveCount(wait.waitForPool),
      `pool ${wait.poolId} waits for waves pool ${wait.waitForPool} does not run`)
  }
  requireValue(waits.every(wait => !waiting.has(wait.waitForPool)), 'a waited-for pool cannot wait itself')
}
