const reasoningEfforts = new Set(['none', 'low', 'medium', 'high', 'max'])
const dshReasoningEfforts = new Set(['none', 'low', 'high', 'max'])
// DSH owns retry state inside one model step, so an incomplete stream can be
// replayed without restarting the lane or committing its partial assistant
// output. Every native DSH connection uses the same bounded retry policy;
// the provider changes only the connection and model identity.
const dshRetryableCodes = [
  'EMPTY_RESPONSE',
  // A tool call with broken arguments (DSH 0.3.0 reports it as its own code): ask again instead of ending the turn.
  'INVALID_TOOL_ARGUMENTS',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
]

export function validateCoreReasoning(input) {
  if (!reasoningEfforts.has(input.reasoningEffort) || input.thinking !== undefined) {
    throw new Error('invalid core reasoning configuration')
  }
  return { reasoningEffort: input.reasoningEffort }
}

export function dshReasoningConfig(input) {
  const thinking = input.thinking === undefined && input.reasoningEffort === 'max'
    ? 'enabled'
    : input.thinking
  if (!dshReasoningEfforts.has(input.reasoningEffort)
    || !['enabled', 'disabled'].includes(thinking)
    || ((thinking === 'disabled') !== (input.reasoningEffort === 'none'))) {
    throw new Error('invalid additive reasoning configuration')
  }
  return {
    thinking,
    reasoningEffort: thinking === 'disabled' ? 'off' : input.reasoningEffort,
  }
}

/** Resolve optional authentication headers through the existing API-key credential path. */
// A Codex-only native access program, passed to `codex --cyber-access-program`.
export function validCodexAccessProgram(backend, program) {
  return program === undefined
    || (backend === 'codex' && typeof program === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(program))
}

// Claude subscription accounts in use order: the pool's credentialSource, then its fallbacks.
// The runner passes the active token as CLAUDE_CODE_OAUTH_TOKEN, so no fallback may use that name.
export function validClaudeAccounts(names) {
  return Array.isArray(names) && names.length >= 2 && names.length <= 8
    && names.every(name => typeof name === 'string' && /^CLAUDE_[A-Z0-9_]*OAUTH_TOKEN$/.test(name))
    && new Set(names).size === names.length && !names.slice(1).includes('CLAUDE_CODE_OAUTH_TOKEN')
}

/** An advisor policy (contracts.ts AdvisorPolicy), 1 to 20 answers per attempt and an effort other than none, on one of:
 * - claude (the default when backend is absent): a claude-* model on subscription bindings other than CLAUDE_CODE_OAUTH_TOKEN;
 * - dsh-chat-completions: any model behind an OpenAI-style chat-completions endpoint (DeepSeek, GLM, Kimi, ...), with its
 *   provider, connection (https baseUrl, *_API_KEY binding, optional headersEnv and maxTokens) and an effort DSH accepts;
 * - codex: a GPT model through `codex exec` on a Codex login binding named *_AUTH_JSON.
 * Optionally only discovery research from wave fromWave (0 to 63) on, and only on lanes 1 to `lanes` (1 to 64). */
export const ADVISOR_POLICY_KEYS = ['backend', 'provider', 'connection', 'model', 'credentialSource', 'fallbackCredentialSources',
  'maxUses', 'reasoningEffort', 'fromWave', 'lanes']
export const ADVISOR_BACKENDS = ['claude', 'dsh-chat-completions', 'codex']
const ADVISOR_CONNECTION_KEYS = ['baseUrl', 'apiKeyEnv', 'headersEnv', 'maxTokens']

function validAdvisorConnection(connection) {
  if (connection === null || typeof connection !== 'object' || Array.isArray(connection)
    || !Object.keys(connection).every(key => ADVISOR_CONNECTION_KEYS.includes(key))
    || typeof connection.baseUrl !== 'string' || !/^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(connection.apiKeyEnv ?? '')
    || (connection.maxTokens !== undefined
      && !(Number.isSafeInteger(connection.maxTokens) && connection.maxTokens >= 1024 && connection.maxTokens <= 256000))) return false
  try {
    const endpoint = new URL(connection.baseUrl)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return false
    modelHeaderCredentialNames(connection)
  } catch { return false }
  return true
}

export function validAdvisorPolicy(policy) {
  return advisorPolicyIssue(policy) === undefined
}

const wholeNumber = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max

/** The first rule an advisor policy breaks, in words, or undefined when the policy is valid. */
export function advisorPolicyIssue(policy) {
  if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) return 'advisor must be an object'
  const unknown = Object.keys(policy).filter(key => !ADVISOR_POLICY_KEYS.includes(key))
  if (unknown.length > 0) return `unknown key ${unknown.join(', ')} (allowed: ${ADVISOR_POLICY_KEYS.join(', ')})`
  const backend = policy.backend ?? 'claude'
  if (!ADVISOR_BACKENDS.includes(backend)) return `backend must be ${ADVISOR_BACKENDS.join(', ')} or left out (claude)`
  if (!wholeNumber(policy.maxUses, 1, 20)) return 'maxUses must be a whole number from 1 to 20'
  if (policy.fromWave !== undefined && !wholeNumber(policy.fromWave, 0, 63)) return 'fromWave must be a whole number from 0 to 63'
  if (policy.lanes !== undefined && !wholeNumber(policy.lanes, 1, 64)) return 'lanes must be a whole number from 1 to 64'
  if (typeof policy.model !== 'string') return 'model is required'
  if (backend === 'claude') {
    if (policy.provider !== undefined || policy.connection !== undefined) return 'a Claude advisor takes no provider or connection'
    if (!/^claude-[a-z0-9.-]{1,60}$/.test(policy.model)) return 'a Claude advisor needs a claude-* model'
    if (typeof policy.credentialSource !== 'string' || !/^CLAUDE_[A-Z0-9_]*OAUTH_TOKEN$/.test(policy.credentialSource)) {
      return 'a Claude advisor needs a CLAUDE_*OAUTH_TOKEN credentialSource'
    }
    if (policy.credentialSource === 'CLAUDE_CODE_OAUTH_TOKEN') return 'credentialSource must not be CLAUDE_CODE_OAUTH_TOKEN'
    if (policy.fallbackCredentialSources !== undefined && !(Array.isArray(policy.fallbackCredentialSources)
      && validClaudeAccounts([policy.credentialSource, ...policy.fallbackCredentialSources]))) {
      return 'fallbackCredentialSources must be 1 to 7 other CLAUDE_*OAUTH_TOKEN bindings, as for Claude pools'
    }
    if (!['low', 'medium', 'high', 'max'].includes(policy.reasoningEffort)) return 'reasoningEffort must be low, medium, high or max'
    return undefined
  }
  if (backend === 'dsh-chat-completions') {
    if (policy.credentialSource !== undefined || policy.fallbackCredentialSources !== undefined) {
      return 'a dsh-chat-completions advisor takes its key from connection.apiKeyEnv, not credentialSource'
    }
    if (typeof policy.provider !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(policy.provider)) return 'provider is required (lowercase name)'
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(policy.model)) return 'model is not a valid model name'
    if (!['low', 'high', 'max'].includes(policy.reasoningEffort)) return 'reasoningEffort must be low, high or max'
    if (!validAdvisorConnection(policy.connection)) {
      return 'connection needs baseUrl (https, no credentials, query or fragment), apiKeyEnv (*_API_KEY), optional headersEnv '
        + 'and maxTokens 1024 to 256000'
    }
    return undefined
  }
  if (policy.provider !== undefined || policy.connection !== undefined || policy.fallbackCredentialSources !== undefined) {
    return 'a codex advisor takes no provider, connection or fallbackCredentialSources'
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(policy.model)) return 'model is not a valid model name'
  if (typeof policy.credentialSource !== 'string' || !/^[A-Z][A-Z0-9_]{0,119}_AUTH_JSON$/.test(policy.credentialSource)) {
    return 'a codex advisor needs a *_AUTH_JSON credentialSource'
  }
  if (!['low', 'medium', 'high', 'max'].includes(policy.reasoningEffort)) return 'reasoningEffort must be low, medium, high or max'
  return undefined
}

/** The bindings an advisor reads, in use order: Claude accounts; a DSH key and its header keys; a Codex login. */
export function advisorCredentialBindings(policy) {
  if (policy === undefined || policy === null) return []
  const backend = policy.backend ?? 'claude'
  if (backend === 'dsh-chat-completions') return [policy.connection.apiKeyEnv, ...modelHeaderCredentialNames(policy.connection)]
  if (backend === 'codex') return [policy.credentialSource]
  return [policy.credentialSource, ...(policy.fallbackCredentialSources ?? [])]
}

/** Whether a binding's value fits its advisor backend: a Claude OAuth token, a non-empty key, or a Codex login with an account ID. */
export function validAdvisorCredential(policy, name, value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  const backend = policy?.backend ?? 'claude'
  if (backend === 'claude') return value.startsWith('sk-ant-oat')
  if (backend === 'codex' && name === policy.credentialSource) return codexLoginAccountId(value) !== null
  return true
}

/** The ChatGPT account ID of a Codex login (auth.json), or null. */
export function codexLoginAccountId(auth) {
  try {
    const value = JSON.parse(auth).tokens?.account_id
    return typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value) ? value : null
  } catch { return null }
}

/** Whether a discovery research task of that wave and lane gets its pool's advisor (fromWave and lanes). */
export function advisorAppliesToResearch(policy, wave, lane) {
  return (policy.fromWave === undefined || wave >= policy.fromWave) && (policy.lanes === undefined || lane <= policy.lanes)
}

export function modelHeaderCredentialNames(connection) {
  const headers = connection?.headersEnv
  if (headers === undefined) return []
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)
    || Object.entries(headers).some(([name, env]) =>
      !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name)
      || /^(authorization|proxy-authorization|host|cookie|content-type|content-length|transfer-encoding|connection)$/i.test(name)
      || typeof env !== 'string' || !/^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(env))
    || new Set(Object.keys(headers).map(name => name.toLowerCase())).size !== Object.keys(headers).length
    || new URL(connection.baseUrl).protocol !== 'https:') {
    throw new Error('invalid model header credential references')
  }
  return [...new Set(Object.values(headers))]
}

export function renderDshReasoningPatch(input) {
  const headerCredentials = modelHeaderCredentialNames(input.connection)
  const config = dshReasoningConfig(input)
  const subagents = input.subagents ?? { mode: 'disabled' }
  if (subagents.mode !== 'disabled' || Object.keys(subagents).length !== 1) {
    throw new Error('native subagents are unsupported by the additive adapter')
  }
  const { baseUrl, apiKeyEnv } = input.connection ?? {}
  const endpoint = new URL(baseUrl)
  if ((endpoint.protocol !== 'https:'
      && !(endpoint.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)))
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !/^[A-Z][A-Z0-9_]*_API_KEY$/.test(apiKeyEnv ?? '')
    || typeof input.model !== 'string' || !input.model.trim()) {
    throw new Error('invalid native DSH connection')
  }
  const contextWindow = input.connection.contextWindow ?? 1000000
  const maxTokens = input.connection.maxTokens ?? 256000
  if (![contextWindow, maxTokens].every(value => Number.isSafeInteger(value) && value > 0 && value <= 2000000)
    || maxTokens > contextWindow) throw new Error('invalid native DSH token limits')
  const searchPatch = [
    '- id: tool-web', '  disabled: true',
    '- id: web-search-deepseek', '  disabled: true',
  ]
  if (input.searchConnection !== undefined) {
    const { provider, apiKeyEnv: searchApiKeyEnv } = input.searchConnection
    if (provider !== 'exa' || !/^[A-Z][A-Z0-9_]*_API_KEY$/.test(searchApiKeyEnv ?? '')) {
      throw new Error('invalid native DSH search connection')
    }
    searchPatch.push(
      '- insert:',
      '    - id: exa-mcp',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: exa',
      '        transport: streamable-http',
      `        url: ${JSON.stringify(exaMcpUrl)}`,
      '        headers:',
      `          Authorization: !!js String("Bearer " + process.env.${searchApiKeyEnv})`,
      `          x-exa-source: ${JSON.stringify(exaSourceLabel(input.searchAttribution))}`,
      '        toolCallTimeoutMs: 120000',
      '        failOnStartupError: true',
      '',
    )
  }
  return [
    '- id: llm-deepseek',
    '  disabled: true',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      deepseek-official:',
    '        api: openai-completions',
    `        baseURL: ${JSON.stringify(endpoint.href.replace(/\/$/, ''))}`,
    `        apiKeyEnv: ${JSON.stringify(apiKeyEnv)}`,
    ...(headerCredentials.length === 0 ? [] : [
      '        headers:',
      ...Object.entries(input.connection.headersEnv).map(([header, name]) =>
        `          ${JSON.stringify(header)}: !!js process.env.${name}`),
    ]),
    '        compat:',
    '          thinkingFormat: deepseek',
    '          supportsDeveloperRole: false',
    '          supportsStore: false',
    ...(input.connection.promptCacheKey === true ? ['          promptCacheKeyMode: enabled'] : []),
    '          maxTokensField: max_tokens',
    '          requiresReasoningContentOnAssistantMessages: true',
    '        models:',
    `          - id: ${JSON.stringify(input.model)}`,
    '            input: [text]',
    `            contextWindow: ${input.connection.contextWindow ?? 1000000}`,
    `            maxTokens: ${input.connection.maxTokens ?? 256000}`,
    '            reasoningEfforts:',
    '              off: null',
    '              low: low',
    '              high: high',
    '              max: max',
    `        reasoning: ${config.reasoningEffort}`,
    '        retryPolicy:',
    '          mode: normal',
    '          maxRetries: 6',
    '          backoff:',
    '            initialDelayMs: 2500',
    // Native normal mode delegates provider Retry-After values above this cap.
    '            maxDelayMs: 3600000',
    '            jitterRatio: 0.2',
    '          retryableCodes:',
    ...dshRetryableCodes.map(code => `            - ${code}`),
    '',
    ...searchPatch,
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    `    model: ${JSON.stringify(input.model)}`,
    '',
    '# Keep provider requests standard; these optional contributors add vendor fields.',
    '- id: session-log-deepseek',
    '  disabled: true',
    '- id: plugin-package-inventory-deepseek',
    '  disabled: true',
    '# Audit tasks already have names; a title-generation LLM call adds no result.',
    '- id: session-title-llm',
    '  disabled: true',
    '',
    '- id: subagent',
    '  config:',
    '    maxDepth: 1',
    '    maxActiveSubagents: 1',
    '',
    '# Subagent availability is sealed into each task by the audit manifest.',
    '- id: tool-subagent',
    '  disabled: true',
    '- id: tool-subagent-fork',
    '  disabled: true',
    '- id: tool-subagent-control',
    '  disabled: true',
    '- id: subagent-spawn-in-process',
    '  disabled: true',
    '- id: subagent-fork-in-process',
    '  disabled: true',
    '',
    '# DSH workflows are a separate orchestration layer and remain disabled.',
    '- id: workflow-ptc',
    '  disabled: true',
    '- id: tool-workflow',
    '  disabled: true',
    '',
  ].join('\n')
}

// Advanced search adds domain and date filters and subpage crawling; it counts as a search.
export const exaMcpUrl = 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa,web_fetch_exa'

/** Operational attribution only: never include target details, prompts or run identifiers. */
export function exaSourceLabel(attribution) {
  const fields = ['agent', 'stage', 'wave', 'task']
  if (!attribution || fields.some(name => typeof attribution[name] !== 'string'
    || !/^[A-Za-z0-9._/-]{1,160}$/.test(attribution[name]))) {
    throw new Error('invalid native Exa attribution')
  }
  const label = `swarm;${fields.map(name => `${name}=${attribution[name]}`).join(';')}`
  if (label.length > 256) throw new Error('native Exa attribution exceeds source limit')
  return label
}

/** Official remote Exa MCP; its key stays in the process environment. */
export function codexExaConfig(connection, attribution) {
  if (connection?.provider !== 'exa' || !/^[A-Z][A-Z0-9_]{0,119}_API_KEY$/.test(connection.apiKeyEnv)) {
    throw new Error('invalid native Exa connection')
  }
  return [
    '--disable', 'standalone_web_search', '--config', 'web_search="disabled"',
    '--config', `mcp_servers.exa.url=${JSON.stringify(exaMcpUrl)}`,
    '--config', `mcp_servers.exa.bearer_token_env_var="${connection.apiKeyEnv}"`,
    '--config', 'mcp_servers.exa.tool_timeout_sec=120',
    '--config', `mcp_servers.exa.http_headers={"x-exa-source"=${JSON.stringify(exaSourceLabel(attribution))}}`,
  ]
}
