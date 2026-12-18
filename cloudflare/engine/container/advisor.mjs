// The advisor: an agent asks another model for a second opinion with `ack3-advise`. The model is
// Claude (a subscription), any chat-completions model (an API key) or GPT through Codex (a Codex login).
// The root agent runner owns the credentials and serves one socket; each question runs as its own
// user (ADVISOR_UID), so the agent (UID 10001) never sees them. A used-up account is skipped, never
// waited for: the agent gets an "unavailable" answer at once.
import { spawn } from 'node:child_process'
import { chmod, chown, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { credentialsFromJson } from './credential-json.mjs'
import { advisorCredentialBindings, codexLoginAccountId, validAdvisorCredential,
  validAdvisorPolicy } from './reasoning-config.mjs'

export const ADVISOR_SOCKET_DIRECTORY = '/run/ack3-advisor'
export const ADVISOR_SOCKET = `${ADVISOR_SOCKET_DIRECTORY}/advisor.sock`
/** Root-owned count of this attempt's advisor questions, any outcome; `ack3-submit` reads it (a steering task must ask). */
export const ADVISOR_CALLS_FILE = `${ADVISOR_SOCKET_DIRECTORY}/calls.json`
export const ADVISOR_UID = 10002
export const ADVISOR_LIMITS = Object.freeze({
  maxUses: 20,
  questionCharacters: 20_000,
  files: 10,
  fileCharacters: 60_000,
  totalFileCharacters: 200_000,
  taskPromptCharacters: 40_000,
  answerCharacters: 40_000,
  requestBytes: 1_000_000,
  // One question may take this long; the agent's command time limit is at least an hour.
  timeoutMs: 15 * 60_000,
  // Failed questions (not quota skips) after which the advisor stops for this attempt.
  failures: 3,
})
const iso = value => new Date(value).toISOString()

/** The advisor policy the Worker sends in the request, with the advisor's instructions; tokens are named, never included. */
export function validAdvisorRequest(advisor) {
  if (advisor === null || typeof advisor !== 'object' || Array.isArray(advisor)) return false
  const { instructions, ...policy } = advisor
  return validAdvisorPolicy(policy) && policy.maxUses <= ADVISOR_LIMITS.maxUses
    && typeof instructions === 'string' && instructions.trim().length > 0 && instructions.length <= 20_000
}

/** The advisor's accounts in use order: Claude subscriptions, or the one API key or Codex login. */
export function advisorAccounts(advisor) {
  const backend = advisor?.backend ?? 'claude'
  if (backend === 'dsh-chat-completions') return [advisor.connection?.apiKeyEnv]
  if (backend === 'codex') return [advisor.credentialSource]
  return [advisor?.credentialSource, ...(Array.isArray(advisor?.fallbackCredentialSources) ? advisor.fallbackCredentialSources : [])]
}

/** Whether every binding the advisor reads is present and fits its backend. */
export function advisorCredentialsPresent(advisor, environment) {
  return advisorCredentialBindings(advisor).every(name => validAdvisorCredential(advisor, name, environment[name]))
}

/** The agent's environment without the advisor's credentials. A binding the agent uses itself (`keep`: the same API key as
 * its own pool, say) stays: the agent already holds it. */
export function withoutAdvisorCredentials(environment, advisor, keep = []) {
  if (advisor === undefined) return environment
  const names = advisorCredentialBindings(advisor).filter(name => !keep.includes(name))
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !names.includes(name)))
}

/** The credential one question runs with: the Claude token, the API key with its header values, or the Codex login. */
export function advisorQueryCredential(advisor, environment, account) {
  const value = environment[account]
  if (!validAdvisorCredential(advisor, account, value)) return undefined
  const backend = advisor.backend ?? 'claude'
  if (backend === 'dsh-chat-completions') {
    const headers = {}
    for (const [header, name] of Object.entries(advisor.connection.headersEnv ?? {})) {
      if (typeof environment[name] !== 'string' || environment[name].trim() === '') return undefined
      headers[header] = environment[name]
    }
    return { apiKey: value, headers }
  }
  return value
}

/** Every secret value in a query credential, longest first: the token or key, header values, and each token of a Codex login. */
export function credentialSecrets(credential) {
  const values = typeof credential === 'string'
    ? [credential, ...credentialsFromJson(credential).map(item => item.value)]
    : [credential?.apiKey, ...Object.values(credential?.headers ?? {})]
  return [...new Set(values.filter(value => typeof value === 'string' && value.length >= 8))].sort((a, b) => b.length - a.length)
}

/** An answer with any credential value replaced: a Codex advisor can read its own login file, so its answer is checked. */
export function redactAnswer(text, credential) {
  let redacted = text
  for (const secret of credentialSecrets(credential)) redacted = redacted.replaceAll(secret, '[redacted credential]')
  return redacted
}

function clip(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[... shortened: ${text.length - limit} more characters]`
}

/** Check one question from `ack3-advise`. Returns the question or an error message for the agent. */
export function parseAdvisorQuestion(raw) {
  let value
  try { value = JSON.parse(raw) } catch { return { error: 'The request was not valid JSON.' } }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { error: 'The request was not an object.' }
  const question = typeof value.question === 'string' ? value.question.trim() : ''
  if (question === '') return { error: 'Ask a question: ack3-advise "your question" [--file path[:start-end]].' }
  if (question.length > ADVISOR_LIMITS.questionCharacters) {
    return { error: `The question is too long (${question.length} characters; at most ${ADVISOR_LIMITS.questionCharacters}).` }
  }
  const files = value.files ?? []
  if (!Array.isArray(files) || files.length > ADVISOR_LIMITS.files
    || !files.every(file => file !== null && typeof file === 'object' && typeof file.path === 'string'
      && file.path.length > 0 && file.path.length <= 500 && typeof file.text === 'string'
      && file.text.length <= ADVISOR_LIMITS.fileCharacters)) {
    return { error: `Attach at most ${ADVISOR_LIMITS.files} files of at most ${ADVISOR_LIMITS.fileCharacters} characters each.` }
  }
  const total = files.reduce((sum, file) => sum + file.text.length, 0)
  if (total > ADVISOR_LIMITS.totalFileCharacters) {
    return { error: `The attached files are too long (${total} characters; at most ${ADVISOR_LIMITS.totalFileCharacters}). Attach line ranges.` }
  }
  return { question, files: files.map(file => ({ path: file.path, text: file.text })) }
}

/** The advisor's prompt: the agent's task (the start, which holds the scope), its files, its question. */
export function advisorPrompt({ taskPrompt, question, files }) {
  return [
    'An agent working on the task below asks for your advice.',
    '<task>', clip(taskPrompt, ADVISOR_LIMITS.taskPromptCharacters), '</task>',
    ...files.flatMap(file => [`<file path=${JSON.stringify(file.path)}>`, file.text, '</file>']),
    '<question>', question, '</question>',
  ].join('\n')
}

/** The advisor's state for one attempt. `runQuery(token, input)` asks the model once. */
export function createAdvisor({ advisor, environment, taskPrompt, runQuery, log = () => {}, now = Date.now }) {
  const accounts = advisorAccounts(advisor)
  const exhaustedUntil = accounts.map(() => null)
  const calls = []
  let used = 0
  let failures = 0
  let queue = Promise.resolve()

  async function answer(payload) {
    const parsed = parseAdvisorQuestion(payload)
    if (parsed.error !== undefined) return { status: 'refused', text: parsed.error }
    if (used >= advisor.maxUses) {
      return { status: 'refused', text: `The advisor was already asked ${used} of ${advisor.maxUses} times in this task. Continue on your own.` }
    }
    if (failures >= ADVISOR_LIMITS.failures) {
      return { status: 'refused', text: 'The advisor failed several times in this task and is off. Continue on your own.' }
    }
    const startedAt = now()
    const input = { backend: advisor.backend ?? 'claude', model: advisor.model, reasoningEffort: advisor.reasoningEffort,
      ...(advisor.connection === undefined ? {} : { baseUrl: advisor.connection.baseUrl, maxTokens: advisor.connection.maxTokens }),
      systemPrompt: advisor.instructions, prompt: advisorPrompt({ taskPrompt, ...parsed }) }
    log(`ack3-advise: question ${used + 1} of ${advisor.maxUses} to ${advisor.model}: ${clip(parsed.question, 2_000)}\n`)
    // Each account is tried at most once per question, in list order, skipping used-up ones.
    for (let index = 0; index < accounts.length; index += 1) {
      if (exhaustedUntil[index] !== null && exhaustedUntil[index] > now()) continue
      const credential = advisorQueryCredential(advisor, environment, accounts[index])
      if (credential === undefined) continue
      const result = await runQuery(credential, input)
      if (result.exhausted) {
        exhaustedUntil[index] = Number.isFinite(result.resetAt) ? result.resetAt : now() + 60 * 60_000
        log(`ack3-advise: account ${accounts[index]} is used up or rate-limited until ${iso(exhaustedUntil[index])}\n`)
        continue
      }
      const call = { startedAt: iso(startedAt), endedAt: iso(now()), account: accounts[index],
        inputTokens: result.inputTokens ?? 0, outputTokens: result.outputTokens ?? 0 }
      if (typeof result.text === 'string' && result.text.trim() !== '') {
        used += 1
        calls.push({ ...call, outcome: 'answered' })
        log(`ack3-advise: answered in ${Math.round((now() - startedAt) / 1000)} s (${call.inputTokens} input, ${call.outputTokens} output tokens)\n`)
        return { status: 'answered', text: clip(redactAnswer(result.text, credential).trim(), ADVISOR_LIMITS.answerCharacters) }
      }
      failures += 1
      calls.push({ ...call, outcome: 'failed' })
      log(`ack3-advise: failed: ${clip(String(result.error ?? 'no answer'), 500)}\n`)
      return { status: 'failed', text: 'The advisor could not answer this time. Continue on your own, or ask again later with a shorter question.' }
    }
    const resets = exhaustedUntil.filter(value => value !== null)
    const until = resets.length === 0 ? null : Math.min(...resets)
    calls.push({ startedAt: iso(startedAt), endedAt: iso(now()), outcome: 'unavailable', inputTokens: 0, outputTokens: 0 })
    return { status: 'unavailable', text: `The advisor is unavailable${until === null ? '' : ` until ${iso(until)}`} (usage or rate limit). Continue on your own; do not wait for it.` }
  }

  return {
    calls,
    /** Questions are answered one at a time, in arrival order. */
    ask(payload) {
      const next = queue.then(() => answer(payload))
      queue = next.catch(() => {})
      return next
    },
  }
}

/** The query process's environment for one credential: the Claude token, the API key and header values, or the
 * Codex home holding the login (written once per attempt, so Codex keeps any token it refreshes). */
export async function advisorQueryEnvironment(input, credential, home, owner = ADVISOR_UID) {
  const base = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: home }
  if (input.backend === 'dsh-chat-completions') {
    return { ...base, ACK3_ADVISOR_API_KEY: credential.apiKey, ACK3_ADVISOR_HEADERS: JSON.stringify(credential.headers) }
  }
  if (input.backend === 'codex') {
    const codexHome = `${home}/codex-home`
    if (!existsSync(`${codexHome}/auth.json`)) {
      await mkdir(codexHome, { recursive: true, mode: 0o700 })
      await writeFile(`${codexHome}/auth.json`, credential, { mode: 0o600 })
      await chown(codexHome, owner, owner).catch(() => {})
      await chown(`${codexHome}/auth.json`, owner, owner).catch(() => {})
    }
    return { ...base, CODEX_HOME: codexHome, ACK3_ADVISOR_CODEX_ACCOUNT: codexLoginAccountId(credential) ?? '' }
  }
  return { ...base, CLAUDE_CODE_OAUTH_TOKEN: credential }
}

/** Ask the model once, as the advisor user, through ack3-advisor-query. */
export function spawnAdvisorQuery({ home, command = 'setpriv', prefix = [`--reuid=${ADVISOR_UID}`, `--regid=${ADVISOR_UID}`,
  '--clear-groups', '--inh-caps=-all', '--ambient-caps=-all', 'node', '/usr/local/bin/ack3-advisor-query.mjs'],
timeoutMs = ADVISOR_LIMITS.timeoutMs, children = new Set(), owner = ADVISOR_UID } = {}) {
  return async (credential, input) => {
    let env
    try { env = await advisorQueryEnvironment(input, credential, home, owner) }
    catch (error) { return { error: `advisor setup failed: ${error instanceof Error ? error.message : String(error)}` } }
    return new Promise(resolve => {
    const child = spawn(command, prefix, {
      cwd: home,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.add(child)
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', chunk => { if (stdout.length < 2_000_000) stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4_000) })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
    const finish = code => {
      clearTimeout(timer)
      children.delete(child)
      let result = null
      for (const line of stdout.split('\n')) {
        try {
          const value = JSON.parse(line)
          if (value?.type === 'advisor_result') result = value
        } catch {}
      }
      resolve(result ?? { error: `advisor process exited with ${code}: ${stderr.slice(-500)}` })
    }
    child.on('close', finish)
    child.on('error', error => finish(error.message))
    })
  }
}

/** Serve `ack3-advise` on ADVISOR_SOCKET for this attempt. Returns { calls, close() }. */
export async function startAdvisorBroker({ advisor, environment, taskPrompt, log, home = '/tmp/ack3-advisor-home',
  socketDirectory = ADVISOR_SOCKET_DIRECTORY, runQuery, owner = ADVISOR_UID }) {
  await rm(home, { recursive: true, force: true })
  await mkdir(home, { recursive: true, mode: 0o700 })
  await chown(home, owner, owner).catch(() => {})
  await mkdir(socketDirectory, { recursive: true, mode: 0o755 })
  await chmod(socketDirectory, 0o755)
  const socketPath = `${socketDirectory}/advisor.sock`
  const callsPath = `${socketDirectory}/calls.json`
  await rm(socketPath, { force: true })
  const children = new Set()
  const sockets = new Set()
  const state = createAdvisor({ advisor, environment, taskPrompt, log,
    runQuery: runQuery ?? spawnAdvisorQuery({ home, children, owner }) })
  // Written after each question; the folder is root's, so only the runner can change it.
  const recordCalls = () => writeFile(callsPath, `${JSON.stringify({ calls: state.calls.length })}\n`, { mode: 0o644 }).catch(() => {})
  await recordCalls()
  // Half-open: the client ends its side after the question; the answer still goes back.
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let raw = ''
    let tooLarge = false
    socket.on('error', () => {})
    socket.on('data', chunk => {
      if (tooLarge) return
      raw += chunk.toString('utf8')
      if (Buffer.byteLength(raw) > ADVISOR_LIMITS.requestBytes) {
        tooLarge = true
        socket.end(`${JSON.stringify({ status: 'refused', text: 'The request is too large. Attach line ranges.' })}\n`)
      }
    })
    socket.on('end', () => {
      if (tooLarge) return
      state.ask(raw).then(
        async reply => { await recordCalls(); socket.end(`${JSON.stringify(reply)}\n`) },
        async () => {
          await recordCalls()
          socket.end(`${JSON.stringify({ status: 'failed', text: 'The advisor failed. Continue on your own.' })}\n`)
        },
      )
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  // Any local user may connect; only the agent runs commands in this container.
  await chmod(socketPath, 0o666)
  return {
    calls: state.calls,
    /** Stop serving: a question still running is cut off (the caller stops the advisor user's processes). */
    async close() {
      const closed = new Promise(resolve => server.close(() => resolve()))
      for (const child of children) child.kill('SIGKILL')
      for (const socket of sockets) socket.destroy()
      await closed
      await rm(socketPath, { force: true })
      await rm(callsPath, { force: true })
      await rm(home, { recursive: true, force: true })
    },
  }
}
