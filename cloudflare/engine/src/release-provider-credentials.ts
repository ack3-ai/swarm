import { advisorCredentialBindings, modelHeaderCredentialNames, validAdvisorCredential, validClaudeAccounts } from '../container/reasoning-config.mjs'
import type { ExperimentDefinition, TaskDefinition } from './contracts.js'
import type { Env } from './env.js'
import { taskBackend } from './provider-identity.js'
import { PermanentRunFailure, TransientRunFailure } from './run-errors.js'
import { claudeAccountBindings, subscriptionCredentialSource, codexWorkspaceId } from './subscription-credentials.js'

/** The advisor's bindings, in use order (Claude accounts, a DSH key and its header keys, or a Codex login); none without an advisor. */
export function advisorCredentialNames(task: Pick<TaskDefinition, 'advisor'>): string[] {
  return advisorCredentialBindings(task.advisor)
}

/** Runtime secrets may be direct Worker secrets or official Secrets Store bindings. */
export async function resolveCredentialBinding(env: Record<string, unknown>, name: string): Promise<string | null> {
  const binding = env[name]
  if (typeof binding === 'string') return binding.trim() === '' ? null : binding
  if (binding === null || typeof binding !== 'object' || typeof (binding as { get?: unknown }).get !== 'function') {
    return null
  }
  let value: unknown
  try { value = await (binding as { get(): Promise<unknown> }).get() }
  catch { throw new TransientRunFailure(`credential binding ${name} is temporarily unavailable`) }
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** Check the selected sealed tasks before a Workflow can admit paid model work. */
export async function assertReleaseProviderCredentials(
  definition: ExperimentDefinition,
  env: Pick<Env, 'ACK3_CODEX_AUTH_JSON' | 'ACK3_CODEX_WORKSPACE_ID'> & Record<string, unknown>,
  tasks: readonly TaskDefinition[] = definition.stages.flatMap(stage => stage.waves.flatMap(wave => wave.tasks)),
): Promise<void> {
  const reads = new Map<string, Promise<string | null>>()
  const read = (name: string) => {
    let pending = reads.get(name)
    if (pending === undefined) { pending = resolveCredentialBinding(env, name); reads.set(name, pending) }
    return pending
  }
  const present = async (name: string): Promise<boolean> => (await read(name)) !== null
  for (const task of tasks) {
    // An advisor's bindings are checked like a pool's of the same backend, so a question never finds a missing one.
    for (const name of advisorCredentialNames(task)) {
      if (!validAdvisorCredential(task.advisor, name, await read(name))) {
        throw new PermanentRunFailure(`advisor credential ${name} is missing or invalid`, 'missing-credentials')
      }
    }
    if (taskBackend(task) === 'codex') {
      const source = subscriptionCredentialSource(task)!
      const auth = await read(source)
      if (!auth || (task.credentialSource === undefined && !(await present('ACK3_CODEX_WORKSPACE_ID')))) {
        throw new PermanentRunFailure('core provider credentials are missing', 'missing-credentials')
      }
      try { codexWorkspaceId(auth, '', task.credentialSource !== undefined) }
      catch { throw new PermanentRunFailure('selected Codex account is invalid', 'missing-credentials') }
      continue
    }
    if (taskBackend(task) === 'claude') {
      if (!/^CLAUDE_[A-Z0-9_]*OAUTH_TOKEN$/.test(task.credentialSource ?? '')
        || (task.fallbackCredentialSources !== undefined && !validClaudeAccounts(claudeAccountBindings(task)))) {
        throw new PermanentRunFailure('Claude subscription binding is invalid', 'invalid-configuration')
      }
      // Every fallback account is checked like the primary, so a switch never finds a missing token.
      for (const name of claudeAccountBindings(task)) {
        if (!(await read(name))?.startsWith('sk-ant-oat')) {
          throw new PermanentRunFailure(`Claude subscription token ${name} is missing or invalid`, 'missing-credentials')
        }
      }
      continue
    }
    if (task.providerClass !== 'additive') continue
    const connection = task.connection
    if (taskBackend(task) !== 'dsh-chat-completions' || connection === undefined
      || !/^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(connection.apiKeyEnv)) {
      throw new PermanentRunFailure(`additive provider connection is invalid for ${task.id}`, 'invalid-configuration')
    }
    if (!(await present(connection.apiKeyEnv))) {
      throw new PermanentRunFailure(`additive provider credential is missing for ${task.id}`, 'missing-credentials')
    }
    for (const name of modelHeaderCredentialNames(connection)) {
      if (!(await present(name))) throw new PermanentRunFailure(`model header credential ${name} is missing`, 'missing-credentials')
    }
  }
  if (tasks.some(task => taskBackend(task) !== 'deterministic')
    && (definition.forceSearch?.enabled === true || definition.nativeSearch?.enabled === true)) {
    const connection = definition.nativeSearch?.searchConnection
    if (definition.nativeSearch?.enabled !== true || connection?.provider !== 'exa'
      || !/^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(connection.apiKeyEnv)) {
      throw new PermanentRunFailure('native Exa connection is not configured', 'invalid-configuration')
    }
    if (!(await present(connection.apiKeyEnv))) {
      throw new PermanentRunFailure('native Exa credential is missing', 'missing-credentials')
    }
  }
}
