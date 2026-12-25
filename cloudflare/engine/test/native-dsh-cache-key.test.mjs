import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderDshReasoningPatch } from '../container/reasoning-config.mjs'

const modules = process.env.ACK3_NATIVE_HARNESS_DIR
  ? resolve(process.env.ACK3_NATIVE_HARNESS_DIR, 'node_modules')
  : fileURLToPath(new URL('../container/harness/node_modules', import.meta.url))
const dsh = join(modules, '.bin/dsh')
const connection = { baseUrl: 'https://provider.example/v1', apiKeyEnv: 'PROVIDER_API_KEY' }
const render = extra => renderDshReasoningPatch({ model: 'fixture-model', thinking: 'enabled',
  reasoningEffort: 'max', connection: { ...connection, ...extra } })

test('the prompt cache key is sent only when the connection asks for it', () => {
  const plain = render({})
  assert.doesNotMatch(plain, /promptCacheKeyMode/)
  assert.equal(render({ promptCacheKey: false }), plain)
  assert.equal(render({ promptCacheKey: true }).replace('          promptCacheKeyMode: enabled\n', ''), plain)
})

/** Runs the installed DSH through `steps` tool calls against a local server; returns the request bodies. */
async function session(t, steps, promptCacheKey) {
  const home = await mkdtemp(join(tmpdir(), 'ack3-dsh-cache-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const requests = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const step = requests.push(JSON.parse(body))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({ id: `reply-${step}`,
      object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    send({ role: 'assistant', reasoning_content: `Step ${step}.` })
    if (step <= steps) {
      send({ tool_calls: [{ index: 0, id: `call_${step}`, type: 'function', function: { name: 'bash',
        arguments: JSON.stringify({ command: `seq 1 ${step * 50}`, description: 'fixture' }) } }] })
      send({}, 'tool_calls')
    } else {
      send({ content: 'Done.' })
      send({}, 'stop')
    }
    response.write(`data: ${JSON.stringify({ id: `reply-${step}`, object: 'chat.completion.chunk', created: 1,
      model: 'fixture-model', choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const profile = join(home, 'dsh/profiles/native-worker')
  await mkdir(profile, { recursive: true })
  await symlink(modules, join(profile, 'node_modules'))
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'fixture', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'], patchReload: 'startup' } } }))
  await writeFile(join(profile, 'cordis.patch.yml'),
    render({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, promptCacheKey }))
  await new Promise((done, fail) => {
    const child = execFile(dsh, ['--profile', 'native-worker', '--json', '-'], { cwd: home, timeout: 60_000,
      maxBuffer: 1 << 26, env: { PATH: process.env.PATH, HOME: home, DSH_HOME: join(home, 'dsh'),
        DSH_PERMISSION_MODE: 'danger-full-access', DSH_TELEMETRY_MODE: 'DISABLED', DSH_TOOLS_MODE: 'native',
        PROVIDER_API_KEY: 'fixture' } }, error => error ? fail(error) : done())
    child.stdin.end('Run the fixture steps.')
  })
  return requests
}

test('installed DSH keeps one cache key and never rewrites earlier messages (no network)',
  { skip: !existsSync(dsh) }, async t => {
    const [keyed, plain] = await Promise.all([session(t, 6, true), session(t, 6, undefined)])
    for (const requests of [keyed, plain]) {
      assert.equal(requests.length, 7)
      // A provider reuses its cache only while every earlier byte stays the same.
      for (let step = 1; step < requests.length; step++) {
        const before = requests[step - 1]
        assert.deepEqual(requests[step].messages.slice(0, before.messages.length), before.messages)
        assert.deepEqual(requests[step].tools, before.tools)
      }
    }
    assert.match(keyed[0].prompt_cache_key, /^session-[a-f0-9-]{36}$/)
    assert.equal(new Set(keyed.map(request => request.prompt_cache_key)).size, 1)
    assert.ok(plain.every(request => !('prompt_cache_key' in request)))
  })
