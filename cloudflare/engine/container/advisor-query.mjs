// ack3-advisor-query: one advisor question, run as the advisor user by the root runner's
// broker (advisor.mjs). The model answers from the question, the files the agent attached
// and the start of the agent's task: Claude and chat-completions models get no tools, and
// Codex runs read-only in an empty folder. Prints one `advisor_result` line.
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { codexUsage } from './codex-usage.mjs'
import { claudeSubscriptionLimits } from './subscription-limits.mjs'

const tokens = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
// A rate limit (429) is retried after Retry-After or 5 minutes; no credit (402) after an hour.
const RATE_LIMIT_MS = 5 * 60_000
const NO_CREDIT_MS = 60 * 60_000

/** Ask a chat-completions model once (streamed, with the request shape DSH sends for a DeepSeek-style provider). */
export async function runDshAdvisorQuery(input, environment, fetchImpl = fetch, now = Date.now, timeoutMs = 14 * 60_000) {
  const apiKey = environment.ACK3_ADVISOR_API_KEY
  if (typeof apiKey !== 'string' || apiKey.trim() === '') return { error: 'advisor API key is missing' }
  let headers = {}
  try { headers = JSON.parse(environment.ACK3_ADVISOR_HEADERS ?? '{}') } catch { return { error: 'advisor headers are invalid' } }
  const body = {
    model: input.model,
    messages: [{ role: 'system', content: input.systemPrompt }, { role: 'user', content: input.prompt }],
    max_tokens: input.maxTokens ?? 64_000,
    stream: true,
    stream_options: { include_usage: true },
    thinking: { type: 'enabled' },
    reasoning_effort: input.reasoningEffort,
  }
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  try {
    const response = await fetchImpl(`${input.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST', signal: abort.signal,
      headers: { ...headers, Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
    })
    if (response.status === 429 || response.status === 402) {
      const retryAfter = Number(response.headers.get('retry-after'))
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000
        : response.status === 429 ? RATE_LIMIT_MS : NO_CREDIT_MS
      return { exhausted: true, resetAt: now() + wait }
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      return { exhausted: false, error: `HTTP ${response.status}: ${text.slice(0, 300)}`, inputTokens: 0, outputTokens: 0 }
    }
    let text = ''
    let usage = null
    let buffer = ''
    const take = line => {
      const data = line.startsWith('data:') ? line.slice(5).trim() : null
      if (data === null || data === '' || data === '[DONE]') return
      let chunk
      try { chunk = JSON.parse(data) } catch { return }
      const content = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.message?.content
      if (typeof content === 'string') text += content
      if (chunk?.usage && typeof chunk.usage === 'object') usage = chunk.usage
    }
    const decoder = new TextDecoder()
    for await (const part of response.body) {
      buffer += decoder.decode(part, { stream: true })
      let end
      while ((end = buffer.indexOf('\n')) !== -1) {
        take(buffer.slice(0, end).replace(/\r$/, ''))
        buffer = buffer.slice(end + 1)
      }
    }
    take(buffer.trim())
    return {
      exhausted: false,
      ...(text.trim() === '' ? { error: 'the model returned no answer' } : { text }),
      inputTokens: tokens(usage?.prompt_tokens),
      outputTokens: tokens(usage?.completion_tokens),
    }
  } catch (caught) {
    return { exhausted: false, error: abort.signal.aborted ? 'the model did not answer in time'
      : caught instanceof Error ? caught.message : String(caught), inputTokens: 0, outputTokens: 0 }
  } finally {
    clearTimeout(timer)
  }
}

/** The `codex exec` arguments for one advisor question: no web search, plugins or sub-agents, read-only, in the advisor's home. */
export function codexAdvisorArguments(input, workspaceId, home) {
  return [
    '--config', 'forced_login_method="chatgpt"',
    '--config', `forced_chatgpt_workspace_id="${workspaceId}"`,
    'exec',
    '--model', input.model,
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--config', 'agents.enabled=false',
    '--disable', 'plugins', '--disable', 'apps', '--disable', 'plugin_sharing', '--disable', 'standalone_web_search',
    '--disable', 'external_agent_memory_import',
    '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
    '--config', `model_reasoning_effort="${input.reasoningEffort}"`, '--config', 'approval_policy="never"',
    '--config', 'sandbox_mode="read-only"',
    '--cd', home, '-',
  ]
}

/** The answer and tokens from `codex exec --json` output, or a used-up login. */
export function codexAdvisorResult(stdout, now = Date.now) {
  let text = ''
  let failure = null
  for (const line of stdout.split('\n')) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
      text = event.item.text
    }
    if (event?.type === 'turn.failed' || event?.type === 'error') {
      failure = String(event.error?.message ?? event.message ?? 'Codex failed')
    }
    if (event?.type === 'turn.completed') failure = null
  }
  if (failure !== null && /usage limit|rate limit reached|quota/i.test(failure)) return { exhausted: true, resetAt: now() + NO_CREDIT_MS }
  const usage = codexUsage(stdout)
  return {
    exhausted: false,
    ...(text.trim() === '' ? { error: failure ?? 'Codex returned no answer' } : { text }),
    inputTokens: usage.rawInputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
  }
}

/** Ask a GPT model once through `codex exec`, with the advisor instructions before the question. */
export async function runCodexAdvisorQuery(input, environment, { command = 'codex', timeoutMs = 14 * 60_000, now = Date.now } = {}) {
  const workspaceId = environment.ACK3_ADVISOR_CODEX_ACCOUNT
  if (!/^[a-f0-9-]{36}$/i.test(workspaceId ?? '')) return { error: 'advisor Codex login is missing' }
  const prompt = `${input.systemPrompt}\n\nAnswer in your reply; do not run commands.\n\n${input.prompt}`
  return new Promise(resolve => {
    const child = spawn(command, codexAdvisorArguments(input, workspaceId, environment.HOME), {
      cwd: environment.HOME,
      env: { PATH: environment.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: environment.HOME, CODEX_HOME: environment.CODEX_HOME },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', chunk => { if (stdout.length < 4_000_000) stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000) })
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    let settled = false
    const finish = code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const result = codexAdvisorResult(stdout, now)
      resolve(result.error !== undefined && code !== 0 && result.exhausted === false
        ? { ...result, error: `${result.error} (codex exited with ${code}: ${stderr.slice(-300)})` } : result)
    }
    child.on('close', finish)
    child.on('error', error => finish(error.message))
  })
}

/** Ask once. A used-up subscription is reported (exhausted, resetAt), never waited for. */
export async function runAdvisorQuery(input, environment, query, now = Date.now) {
  if (!environment.CLAUDE_CODE_OAUTH_TOKEN?.startsWith('sk-ant-oat')) return { error: 'advisor token is missing' }
  const env = {
    PATH: environment.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: environment.HOME,
    CLAUDE_CODE_OAUTH_TOKEN: environment.CLAUDE_CODE_OAUTH_TOKEN,
    CLAUDE_CONFIG_DIR: `${environment.HOME}/.claude`,
    CLAUDECODE: '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
  const session = query({ prompt: input.prompt, options: {
    model: input.model, cwd: environment.HOME, env, systemPrompt: input.systemPrompt,
    persistSession: false, maxTurns: 1,
    settingSources: [], settings: { disableAllHooks: true, disableAutoMemory: true },
    tools: [], strictMcpConfig: true, mcpServers: {},
    effort: input.reasoningEffort, thinking: { type: 'adaptive' },
  } })
  let exhausted = null
  let text = ''
  let usage = null
  let error = null
  try {
    for await (const message of session) {
      if (message.type === 'rate_limit_event') {
        const limits = claudeSubscriptionLimits(message.rate_limit_info, new Date(now()).toISOString())
        exhausted = limits.exhausted ? Date.parse(limits.windows[0]?.resetsAt ?? '') : null
      }
      if (message.type === 'assistant' && message.error === undefined) {
        for (const block of message.message?.content ?? []) {
          if (block?.type === 'text' && typeof block.text === 'string') text += block.text
        }
      }
      if (message.type === 'result') {
        usage = message.usage ?? null
        if (message.is_error) error = message.subtype ?? 'error result'
      }
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  } finally {
    try { await session.close() } catch {}
  }
  if (exhausted !== null) return { exhausted: true, resetAt: Number.isFinite(exhausted) ? exhausted : null }
  return {
    exhausted: false,
    ...(error === null || text.trim() !== '' ? { text } : { error }),
    inputTokens: tokens(usage?.input_tokens) + tokens(usage?.cache_read_input_tokens) + tokens(usage?.cache_creation_input_tokens),
    outputTokens: tokens(usage?.output_tokens),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const input = JSON.parse(raw)
  let result
  if (input.backend === 'dsh-chat-completions') result = await runDshAdvisorQuery(input, process.env)
  else if (input.backend === 'codex') result = await runCodexAdvisorQuery(input, process.env)
  else {
    const require = createRequire('/opt/harness/package.json')
    const { query } = await import(pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href)
    result = await runAdvisorQuery(input, process.env, query)
  }
  process.stdout.write(`${JSON.stringify({ type: 'advisor_result', ...result })}\n`)
}
