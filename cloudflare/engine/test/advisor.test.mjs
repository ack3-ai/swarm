import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ADVISOR_LIMITS, advisorCredentialsPresent, advisorPrompt, redactAnswer, advisorQueryEnvironment, createAdvisor, parseAdvisorQuestion,
  startAdvisorBroker, validAdvisorRequest, withoutAdvisorCredentials } from '../container/advisor.mjs'
import { codexAdvisorArguments, codexAdvisorResult, runAdvisorQuery, runCodexAdvisorQuery, runDshAdvisorQuery } from '../container/advisor-query.mjs'
import { advisorCredentialBindings } from '../container/reasoning-config.mjs'
import { attachedText, parseAdviseArguments } from '../container/ack3-advise.mjs'

const advisor = { model: 'claude-opus-5-5', credentialSource: 'CLAUDE_A_OAUTH_TOKEN', fallbackCredentialSources: ['CLAUDE_B_OAUTH_TOKEN'],
  maxUses: 2, reasoningEffort: 'high', instructions: 'Advise briefly.' }
const environment = { CLAUDE_A_OAUTH_TOKEN: 'sk-ant-oat-a', CLAUDE_B_OAUTH_TOKEN: 'sk-ant-oat-b', DEEPSEEK_API_KEY: 'sk-deepseek' }
const question = (text = 'Is this lead exploitable?', files = []) => JSON.stringify({ question: text, files })

test('the advisor request is a Claude policy with named bindings and instructions', () => {
  assert.equal(validAdvisorRequest(advisor), true)
  const { fallbackCredentialSources: _, ...single } = advisor
  assert.equal(validAdvisorRequest(single), true)
  for (const change of [{ model: 'gpt-6' }, { credentialSource: 'CLAUDE_CODE_OAUTH_TOKEN' }, { credentialSource: 'DEEPSEEK_API_KEY' },
    { maxUses: 0 }, { maxUses: ADVISOR_LIMITS.maxUses + 1 }, { reasoningEffort: 'none' }, { instructions: ' ' },
    { fallbackCredentialSources: ['CLAUDE_A_OAUTH_TOKEN'] }, { token: 'sk-ant-oat-a' }]) {
    assert.equal(validAdvisorRequest({ ...advisor, ...change }), false, JSON.stringify(change))
  }
})

test('the agent gets no advisor token', () => {
  assert.deepEqual(withoutAdvisorCredentials(environment, advisor), { DEEPSEEK_API_KEY: 'sk-deepseek' })
  assert.equal(withoutAdvisorCredentials(environment, undefined), environment)
})

test('questions and attachments are bounded', () => {
  assert.deepEqual(parseAdvisorQuestion(question(' Why? ', [{ path: 'a.sol:1-2', text: '1: x' }])),
    { question: 'Why?', files: [{ path: 'a.sol:1-2', text: '1: x' }] })
  assert.match(parseAdvisorQuestion('{').error, /not valid JSON/)
  assert.match(parseAdvisorQuestion(question('')).error, /Ask a question/)
  assert.match(parseAdvisorQuestion(question('x'.repeat(ADVISOR_LIMITS.questionCharacters + 1))).error, /too long/)
  const big = { path: 'a', text: 'x'.repeat(ADVISOR_LIMITS.fileCharacters) }
  assert.match(parseAdvisorQuestion(question('q', Array(4).fill(big))).error, /attached files are too long/)
  assert.match(parseAdvisorQuestion(question('q', Array(ADVISOR_LIMITS.files + 1).fill({ path: 'a', text: '' }))).error, /at most/)
  const prompt = advisorPrompt({ taskPrompt: 'T'.repeat(ADVISOR_LIMITS.taskPromptCharacters + 5), question: 'Q?',
    files: [{ path: 'src/A.sol:3-4', text: '3: a' }] })
  assert.match(prompt, /shortened: 5 more characters/)
  assert.match(prompt, /<file path="src\/A.sol:3-4">\n3: a\n<\/file>\n<question>\nQ\?\n<\/question>$/)
})

test('the advisor answers up to maxUses, skips a used-up account and never waits', async () => {
  const calls = []
  let now = Date.parse('2026-12-07T10:00:00Z')
  const replies = [
    { exhausted: false, text: 'First answer.', inputTokens: 100, outputTokens: 10 },
    { exhausted: true, resetAt: Date.parse('2026-12-07T15:00:00Z') },
    { exhausted: false, text: 'Second answer.', inputTokens: 200, outputTokens: 20 },
  ]
  const lines = []
  const state = createAdvisor({ advisor, environment, taskPrompt: 'task', now: () => now, log: text => lines.push(text),
    runQuery: async (token, input) => { calls.push({ token, input }); now += 1_000; return replies.shift() } })
  assert.deepEqual(await state.ask(question()), { status: 'answered', text: 'First answer.' })
  assert.deepEqual(await state.ask(question()), { status: 'answered', text: 'Second answer.' })
  assert.deepEqual(calls.map(call => call.token), ['sk-ant-oat-a', 'sk-ant-oat-a', 'sk-ant-oat-b'])
  assert.equal(calls[0].input.model, 'claude-opus-5-5')
  assert.equal(calls[0].input.systemPrompt, 'Advise briefly.')
  assert.match((await state.ask(question())).text, /already asked 2 of 2 times/)
  assert.equal(calls.length, 3)
  assert.deepEqual(state.calls.map(call => [call.outcome, call.account, call.inputTokens]),
    [['answered', 'CLAUDE_A_OAUTH_TOKEN', 100], ['answered', 'CLAUDE_B_OAUTH_TOKEN', 200]])
  assert.ok(lines.some(line => /CLAUDE_A_OAUTH_TOKEN is used up or rate-limited until 2026-12-07T15:00:00.000Z/.test(line)))
  assert.ok(lines.every(line => !line.includes('sk-ant-oat')))
})

test('with every account used up the agent is told at once and the question does not count', async () => {
  let queries = 0
  // A fixed clock before the reset: with the real clock the test fails once the date has passed.
  const now = Date.parse('2026-12-07T14:00:00Z')
  const state = createAdvisor({ advisor: { ...advisor, maxUses: 1 }, environment, taskPrompt: 'task', now: () => now,
    runQuery: async () => { queries += 1; return { exhausted: true, resetAt: Date.parse('2026-12-07T15:00:00Z') } } })
  const first = await state.ask(question())
  assert.equal(first.status, 'unavailable')
  assert.match(first.text, /unavailable until 2026-12-07T15:00:00.000Z.*never wait|do not wait/)
  assert.equal(queries, 2)
  // Before the reset nothing is asked again.
  assert.equal((await state.ask(question())).status, 'unavailable')
  assert.equal(queries, 2)
  assert.deepEqual(state.calls.map(call => call.outcome), ['unavailable', 'unavailable'])
})

test('repeated failures turn the advisor off for the attempt', async () => {
  const state = createAdvisor({ advisor: { ...advisor, maxUses: 10 }, environment, taskPrompt: 'task',
    runQuery: async () => ({ exhausted: false, error: 'boom' }) })
  for (let index = 0; index < ADVISOR_LIMITS.failures; index += 1) assert.equal((await state.ask(question())).status, 'failed')
  assert.match((await state.ask(question())).text, /is off/)
})

test('the broker serves one socket and the client protocol round-trips', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ack3-advisor-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const broker = await startAdvisorBroker({ advisor, environment, taskPrompt: 'task', log: () => {},
    home: join(dir, 'home'), socketDirectory: join(dir, 'run'), owner: process.getuid?.() ?? 0,
    runQuery: async (_token, input) => ({ exhausted: false, text: `Seen: ${input.prompt.includes('<question>\nWhy?') }`,
      inputTokens: 1, outputTokens: 1 }) })
  const ask = payload => new Promise((resolve, reject) => {
    let reply = ''
    const socket = connect(join(dir, 'run', 'advisor.sock'))
    socket.on('connect', () => socket.end(payload))
    socket.on('data', chunk => { reply += chunk })
    socket.on('close', () => resolve(JSON.parse(reply)))
    socket.on('error', reject)
  })
  // ack3-submit reads the root-owned call count (a steering task must ask once).
  const calls = () => JSON.parse(readFileSync(join(dir, 'run', 'calls.json'), 'utf8')).calls
  assert.equal(calls(), 0)
  assert.deepEqual(await ask(question('Why?')), { status: 'answered', text: 'Seen: true' })
  assert.equal(calls(), 1)
  assert.equal((await ask('x'.repeat(ADVISOR_LIMITS.requestBytes + 1))).status, 'refused')
  assert.equal(broker.calls.length, 1)
  await broker.close()
  assert.equal(existsSync(join(dir, 'run', 'calls.json')), false)
})

test('ack3-advise parses questions and line ranges, and runs as an extensionless command', t => {
  assert.deepEqual(parseAdviseArguments(['Is', 'it', 'real?', '--file', 'src/A.sol:10-12', '-f', 'B.sol']),
    { question: 'Is it real?', files: [{ path: 'src/A.sol', start: 10, end: 12 }, { path: 'B.sol' }] })
  assert.deepEqual(parseAdviseArguments(['q', '--file', 'A.sol:7']).files, [{ path: 'A.sol', start: 7, end: 7 }])
  assert.match(parseAdviseArguments(['q', '--file', 'A.sol:9-3']).error, /Invalid --file/)
  assert.match(parseAdviseArguments(['q', '--file']).error, /Usage/)
  assert.equal(attachedText('a\nb\nc\nd', 2, 3), '2: b\n3: c')
  const dir = mkdtempSync(join(tmpdir(), 'ack3-advise-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = join(dir, 'ack3-advise')
  copyFileSync(new URL('../container/ack3-advise.mjs', import.meta.url), command)
  assert.match(execFileSync(process.execPath, [command, '--help'], { encoding: 'utf8' }), /^Usage: ack3-advise/)
  // No broker socket on a developer machine or in CI: the agent is told to continue.
  assert.match(execFileSync(process.execPath, [command, 'Why?'], { encoding: 'utf8' }), /No advisor is configured|could not be reached/)
})

test('one advisor query reports a used-up subscription instead of waiting, or the answer and its tokens', async () => {
  const env = { HOME: '/tmp/advisor-home', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-x', PATH: '/bin' }
  const input = { model: 'claude-opus-5-5', reasoningEffort: 'high', systemPrompt: 'S', prompt: 'P' }
  let options
  const query = messages => ({ prompt, options: given }) => {
    options = { prompt, ...given }
    return Object.assign((async function* () { yield* messages })(), { close: async () => {} })
  }
  const answered = await runAdvisorQuery(input, env, query([
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Check the guard.' }] } },
    { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 } },
  ]))
  assert.deepEqual(answered, { exhausted: false, text: 'Check the guard.', inputTokens: 15, outputTokens: 3 })
  assert.deepEqual(options.tools, [])
  assert.equal(options.systemPrompt, 'S')
  assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-x')
  assert.equal(Object.keys(options.env).some(name => name.endsWith('_API_KEY')), false)
  const rejected = await runAdvisorQuery(input, env, query([
    { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1_765_123_200 } },
    { type: 'result', subtype: 'error_during_execution', is_error: true },
  ]))
  assert.deepEqual(rejected, { exhausted: true, resetAt: 1_765_123_200_000 })
  assert.match((await runAdvisorQuery(input, { ...env, CLAUDE_CODE_OAUTH_TOKEN: '' }, query([]))).error, /token is missing/)
})

const dshAdvisor = { backend: 'dsh-chat-completions', provider: 'example-provider', model: 'glm-5.3',
  connection: { baseUrl: 'https://api.example.test/v1', apiKeyEnv: 'PROVIDER_B_API_KEY', headersEnv: { 'X-Org': 'ORG_HEADER_API_KEY' } },
  maxUses: 2, reasoningEffort: 'max', instructions: 'Advise briefly.' }
const codexLogin = JSON.stringify({ tokens: { account_id: '0d6a1f9e-1111-4222-8333-444455556666', access_token: 'codex-access-secret',
  refresh_token: 'codex-refresh-secret' } })
const codexAdvisor = { backend: 'codex', model: 'gpt-model', credentialSource: 'CODEX_ADVISOR_AUTH_JSON', maxUses: 1,
  reasoningEffort: 'high', instructions: 'Advise briefly.' }

test('any model can advise: chat-completions models on an API key and GPT on a Codex login', () => {
  assert.equal(validAdvisorRequest(dshAdvisor), true)
  assert.equal(validAdvisorRequest(codexAdvisor), true)
  assert.equal(validAdvisorRequest({ ...advisor, backend: 'claude' }), true)
  for (const change of [{ reasoningEffort: 'medium' }, { connection: { ...dshAdvisor.connection, baseUrl: 'http://api.example.test/v1' } },
    { connection: { ...dshAdvisor.connection, apiKeyEnv: 'PROVIDER_B_TOKEN' } }, { credentialSource: 'PROVIDER_B_API_KEY' },
    { provider: undefined }, { connection: { ...dshAdvisor.connection, maxTokens: 10 } }, { backend: 'gemini' }]) {
    assert.equal(validAdvisorRequest({ ...dshAdvisor, ...change }), false, JSON.stringify(change))
  }
  for (const change of [{ credentialSource: 'CLAUDE_A_OAUTH_TOKEN' }, { credentialSource: undefined }, { provider: 'openai' },
    { fallbackCredentialSources: ['OTHER_AUTH_JSON'] }, { reasoningEffort: 'none' }]) {
    assert.equal(validAdvisorRequest({ ...codexAdvisor, ...change }), false, JSON.stringify(change))
  }
  assert.deepEqual(advisorCredentialBindings(dshAdvisor), ['PROVIDER_B_API_KEY', 'ORG_HEADER_API_KEY'])
  assert.deepEqual(advisorCredentialBindings(codexAdvisor), ['CODEX_ADVISOR_AUTH_JSON'])
  assert.equal(advisorCredentialsPresent(dshAdvisor, { PROVIDER_B_API_KEY: 'k', ORG_HEADER_API_KEY: 'h' }), true)
  assert.equal(advisorCredentialsPresent(dshAdvisor, { PROVIDER_B_API_KEY: 'k' }), false)
  assert.equal(advisorCredentialsPresent(codexAdvisor, { CODEX_ADVISOR_AUTH_JSON: codexLogin }), true)
  assert.equal(advisorCredentialsPresent(codexAdvisor, { CODEX_ADVISOR_AUTH_JSON: '{"tokens":{}}' }), false)
})

test('the agent keeps a key it uses itself and loses the advisor-only ones', () => {
  const env = { PROVIDER_B_API_KEY: 'shared', ORG_HEADER_API_KEY: 'h', CODEX_ADVISOR_AUTH_JSON: codexLogin, PATH: '/bin' }
  assert.deepEqual(withoutAdvisorCredentials(env, dshAdvisor, ['PROVIDER_B_API_KEY']),
    { PROVIDER_B_API_KEY: 'shared', CODEX_ADVISOR_AUTH_JSON: codexLogin, PATH: '/bin' })
  assert.deepEqual(withoutAdvisorCredentials(env, codexAdvisor, ['PROVIDER_B_API_KEY']),
    { PROVIDER_B_API_KEY: 'shared', ORG_HEADER_API_KEY: 'h', PATH: '/bin' })
})

test('a chat-completions advisor gets the key and headers, and a rate limit is skipped, not waited for', async () => {
  const calls = []
  let now = Date.parse('2026-12-07T10:00:00Z')
  const replies = [{ exhausted: true, resetAt: now + 300_000 }, { exhausted: false, text: 'Try the refund path.', inputTokens: 9, outputTokens: 4 }]
  const state = createAdvisor({ advisor: dshAdvisor, environment: { PROVIDER_B_API_KEY: 'key-1', ORG_HEADER_API_KEY: 'org-1' },
    taskPrompt: 'task', now: () => now, runQuery: async (credential, input) => { calls.push({ credential, input }); now += 1_000; return replies.shift() } })
  assert.match((await state.ask(question())).text, /unavailable until 2026-12-07T10:05:00.000Z/)
  now += 400_000
  assert.deepEqual(await state.ask(question()), { status: 'answered', text: 'Try the refund path.' })
  assert.deepEqual(calls[0].credential, { apiKey: 'key-1', headers: { 'X-Org': 'org-1' } })
  assert.equal(calls[0].input.backend, 'dsh-chat-completions')
  assert.equal(calls[0].input.baseUrl, 'https://api.example.test/v1')
  assert.deepEqual(state.calls.map(call => [call.outcome, call.account ?? null]), [['unavailable', null], ['answered', 'PROVIDER_B_API_KEY']])
})

test('one chat-completions question: streamed answer and tokens, 429 skipped, other errors reported', async () => {
  const env = { ACK3_ADVISOR_API_KEY: 'key-1', ACK3_ADVISOR_HEADERS: JSON.stringify({ 'X-Org': 'org-1' }) }
  const input = { backend: 'dsh-chat-completions', model: 'glm-5.3', reasoningEffort: 'max', baseUrl: 'https://api.example.test/v1/',
    systemPrompt: 'S', prompt: 'P' }
  let seen
  const stream = chunks => new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
    controller.close()
  } }), { status: 200 })
  const answered = await runDshAdvisorQuery(input, env, async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) }
    return stream(['data: {"choices":[{"delta":{"reasoning_content":"hm"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"Check "}}]}\n',
      '\ndata: {"choices":[{"delta":{"content":"the guard."}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30}}\n\ndata: [DONE]\n\n'])
  })
  assert.deepEqual(answered, { exhausted: false, text: 'Check the guard.', inputTokens: 120, outputTokens: 30 })
  assert.equal(seen.url, 'https://api.example.test/v1/chat/completions')
  assert.equal(seen.init.headers.Authorization, 'Bearer key-1')
  assert.equal(seen.init.headers['X-Org'], 'org-1')
  assert.deepEqual([seen.body.model, seen.body.thinking, seen.body.reasoning_effort, seen.body.stream, seen.body.max_tokens],
    ['glm-5.3', { type: 'enabled' }, 'max', true, 64000])
  assert.deepEqual(seen.body.messages, [{ role: 'system', content: 'S' }, { role: 'user', content: 'P' }])
  const now = () => 1_000_000
  assert.deepEqual(await runDshAdvisorQuery(input, env, async () => new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }), now),
    { exhausted: true, resetAt: 1_030_000 })
  assert.deepEqual(await runDshAdvisorQuery(input, env, async () => new Response('', { status: 402 }), now),
    { exhausted: true, resetAt: 1_000_000 + 3_600_000 })
  assert.match((await runDshAdvisorQuery(input, env, async () => new Response('bad model', { status: 400 }))).error, /HTTP 400: bad model/)
  assert.match((await runDshAdvisorQuery(input, {}, async () => { throw new Error('no call') })).error, /API key is missing/)
})

test('one Codex question: read-only exec, the last agent message, and a used-up login', async t => {
  const args = codexAdvisorArguments({ model: 'gpt-model', reasoningEffort: 'high' }, '0d6a1f9e-1111-4222-8333-444455556666', '/tmp/h')
  assert.ok(args.includes('sandbox_mode="read-only"'))
  assert.ok(args.includes('standalone_web_search'))
  assert.equal(args.includes('sandbox_mode="danger-full-access"'), false)
  assert.deepEqual(args.slice(-3), ['--cd', '/tmp/h', '-'])
  const events = [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { type: 'reasoning', text: 'x' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Look at the nonce.' } },
    { type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 7 } }]
  assert.deepEqual(codexAdvisorResult(events.map(event => JSON.stringify(event)).join('\n')),
    { exhausted: false, text: 'Look at the nonce.', inputTokens: 50, outputTokens: 7 })
  assert.deepEqual(codexAdvisorResult(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit." } }), () => 5),
    { exhausted: true, resetAt: 5 + 3_600_000 })
  // The query runs the CLI with the instructions before the question, from the advisor's home.
  const home = mkdtempSync(join(tmpdir(), 'codex-advisor-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const fake = join(home, 'codex')
  writeFileSync(fake, `#!${process.execPath}\nlet input='';process.stdin.on('data',c=>input+=c).on('end',()=>{require('fs').writeFileSync(process.env.HOME+'/seen.txt',process.argv.slice(2).join(' ')+'\\n'+input);console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Answer.'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:3,output_tokens:2}}))})\n`)
  chmodSync(fake, 0o755)
  const result = await runCodexAdvisorQuery({ model: 'gpt-model', reasoningEffort: 'high', systemPrompt: 'Advise.', prompt: 'Q?' },
    { HOME: home, CODEX_HOME: `${home}/codex-home`, ACK3_ADVISOR_CODEX_ACCOUNT: '0d6a1f9e-1111-4222-8333-444455556666', PATH: '/bin' },
    { command: fake })
  assert.deepEqual(result, { exhausted: false, text: 'Answer.', inputTokens: 3, outputTokens: 2 })
  const seen = readFileSync(join(home, 'seen.txt'), 'utf8')
  assert.match(seen, /forced_chatgpt_workspace_id="0d6a1f9e-1111-4222-8333-444455556666" exec --model gpt-model/)
  assert.match(seen, /\nAdvise\.\n\nAnswer in your reply; do not run commands\.\n\nQ\?$/)
  assert.match((await runCodexAdvisorQuery({}, { HOME: home })).error, /Codex login is missing/)
})

test('the Codex login is written once per attempt, so a token Codex refreshes is kept', async t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-advisor-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const owner = process.getuid()
  const env = await advisorQueryEnvironment({ backend: 'codex' }, codexLogin, home, owner)
  assert.equal(env.CODEX_HOME, `${home}/codex-home`)
  assert.equal(env.ACK3_ADVISOR_CODEX_ACCOUNT, '0d6a1f9e-1111-4222-8333-444455556666')
  assert.equal(Object.values(env).some(value => value.includes('codex-access-secret')), false)
  writeFileSync(`${home}/codex-home/auth.json`, 'refreshed')
  await advisorQueryEnvironment({ backend: 'codex' }, codexLogin, home, owner)
  assert.equal(readFileSync(`${home}/codex-home/auth.json`, 'utf8'), 'refreshed')
  const dsh = await advisorQueryEnvironment({ backend: 'dsh-chat-completions' }, { apiKey: 'k', headers: { 'X-Org': 'o' } }, home, owner)
  assert.deepEqual([dsh.ACK3_ADVISOR_API_KEY, dsh.ACK3_ADVISOR_HEADERS, dsh.CLAUDE_CODE_OAUTH_TOKEN], ['k', '{"X-Org":"o"}', undefined])
  assert.equal((await advisorQueryEnvironment({ backend: 'claude' }, 'sk-ant-oat-z', home, owner)).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-z')
})

test('an answer never carries a credential value back to the agent', async () => {
  const state = createAdvisor({ advisor: codexAdvisor, environment: { CODEX_ADVISOR_AUTH_JSON: codexLogin }, taskPrompt: 'task',
    runQuery: async () => ({ exhausted: false, text: 'auth.json has codex-access-secret and codex-refresh-secret.', inputTokens: 1, outputTokens: 1 }) })
  const reply = await state.ask(question())
  assert.equal(reply.text, 'auth.json has [redacted credential] and [redacted credential].')
  assert.equal(redactAnswer('key sk-glm-123456 and org org-header-1', { apiKey: 'sk-glm-123456', headers: { 'X-Org': 'org-header-1' } }),
    'key [redacted credential] and org [redacted credential]')
  assert.equal(redactAnswer('token sk-ant-oat-abcdef', 'sk-ant-oat-abcdef'), 'token [redacted credential]')
})
