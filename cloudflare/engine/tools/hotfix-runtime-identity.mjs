// Emergency only. Publish this checkout's runtime code to one leased slot while the slot keeps
// reporting the identity its pinned run recorded (ACK3_HOTFIX_REPORTED_VERSION_ID), so that run's
// own controls (cancel, saved-work export) can finish on fixed code. A later code rotation of the
// slot drops the binding and publishes a new identity; rotate only after the pinned run retired.
//
// usage: node tools/hotfix-runtime-identity.mjs SLOT_ID REPORTED_COMMIT [ACCOUNT_ID]
// env:   CLOUDFLARE_API_TOKEN, CONTROL_API_TOKEN, ACK3_ENGINE_URL (CLOUDFLARE_ACCOUNT_ID if no ACCOUNT_ID)
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runtimeCodeUploadForm } from './rotate-runtime-code.mjs'

export const HOTFIX_BINDING = 'ACK3_HOTFIX_REPORTED_VERSION_ID'
const engine = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(engine, '../..')

async function requestJson(url, token, init = {}) {
  const response = await fetch(url, { ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { 'content-type': 'application/json' }), ...init.headers },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000) })
  const body = await response.json()
  if (!response.ok) throw new Error(`request HTTP ${response.status}: ${new URL(url).pathname} ${JSON.stringify(body).slice(0, 300)}`)
  return body
}

const normalizedVersion = value => /^[0-9a-f]{32}$/.test(value)
  ? value.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : value

export async function hotfixRuntimeIdentity({ slotId, reportedCommit, account }) {
  assert.match(slotId ?? '', /^[a-z0-9][a-z0-9-]{0,62}$/, 'slot id is invalid')
  assert.match(reportedCommit ?? '', /^[0-9a-f]{40}$/, 'reported commit must be 40 hex characters')
  assert.match(account ?? '', /^[0-9a-f]{32}$/, 'Cloudflare account id is required')
  const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN, control = process.env.CONTROL_API_TOKEN
  assert.ok(cloudflareToken, 'CLOUDFLARE_API_TOKEN is required')
  assert.ok(control, 'CONTROL_API_TOKEN is required')
  const base = (process.env.ACK3_ENGINE_URL ?? '').replace(/\/$/, '')
  assert.match(base, /^https:\/\//, 'ACK3_ENGINE_URL is required')

  // The identity the slot reports now is the one its pinned run recorded; it must not change.
  const observed = await requestJson(`${base}/v1/runtime-slots/${slotId}/identity`, control)
  assert.equal(observed.id, slotId)
  assert.equal(observed.frameworkCommit, reportedCommit, 'slot reports a different commit; refusing')
  const script = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${observed.workerService}`
  const settings = (await requestJson(`${script}/settings`, cloudflareToken)).result
  const declared = JSON.parse(settings.bindings.find(item => item.name === 'RUNTIME_RELEASE_JSON')?.text ?? 'null')
  for (const field of ['id', 'workerService', 'workflowName', 'containerImageDigest']) {
    assert.equal(declared?.[field], observed[field], `slot binding differs: ${field}`)
  }
  const previous = settings.bindings.find(item => item.name === HOTFIX_BINDING)
  assert.ok(previous === undefined || previous.text === observed.workerVersionId, 'an older hotfix binding differs')
  const deployments = (await requestJson(`${script}/deployments`, cloudflareToken)).result?.deployments ?? []
  const active = deployments[0]?.versions
  assert.ok(Array.isArray(active) && active.length === 1 && active[0].percentage === 100, 'slot is not on one version at 100%')
  const deployedVersion = normalizedVersion(active[0].version_id)
  const native = (await requestJson(`${script}/versions/${deployedVersion}`, cloudflareToken)).result
  const containers = native?.resources?.script_runtime?.containers

  const dir = mkdtempSync(join(tmpdir(), 'ack3-runtime-hotfix-'))
  try {
    const baseConfig = JSON.parse(readFileSync(join(engine, 'wrangler.jsonc'), 'utf8'))
    const buildConfig = join(dir, 'wrangler.json'), outfile = join(dir, 'worker.multipart')
    writeFileSync(buildConfig, JSON.stringify({
      name: 'swarm-runtime-hotfix-build', main: join(engine, 'src/worker.ts'), rules: baseConfig.rules,
      compatibility_date: baseConfig.compatibility_date, compatibility_flags: baseConfig.compatibility_flags,
      define: { __ACK3_RUNTIME_BUILD_COMMIT_SHA__: JSON.stringify(reportedCommit) },
    }), { mode: 0o600 })
    const build = spawnSync(process.execPath, [join(engine, 'node_modules/wrangler/bin/wrangler.js'),
      'deploy', '--config', buildConfig, '--dry-run', '--outfile', outfile], { cwd: engine, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    if (build.error || build.status !== 0) throw new Error(`bundle build failed; nothing was published\n${build.stderr}`)
    const bindings = [...settings.bindings.filter(item => item.name !== HOTFIX_BINDING),
      { type: 'plain_text', name: HOTFIX_BINDING, text: observed.workerVersionId }]
    const form = await runtimeCodeUploadForm(readFileSync(outfile), { ...settings, bindings }, containers)
    const upload = await fetch(`${script}?excludeScript=true&bindings_inherit=strict`, {
      method: 'PUT', headers: { authorization: `Bearer ${cloudflareToken}` }, body: form, redirect: 'error', signal: AbortSignal.timeout(60000) })
    const uploadBody = await upload.json()
    if (!upload.ok || !uploadBody.success) throw new Error(`hotfix publication HTTP ${upload.status}: ${JSON.stringify(uploadBody.errors ?? uploadBody).slice(0, 500)}`)
    const publishedVersion = normalizedVersion(uploadBody.result?.deployment_id)

    // The slot must keep reporting exactly the pinned identity, now from the published code.
    let after
    for (let attempt = 0; attempt < 60; attempt++) {
      try { after = await requestJson(`${base}/v1/runtime-slots/${slotId}/identity`, control) } catch { after = undefined }
      const now = (await requestJson(`${script}/deployments`, cloudflareToken)).result?.deployments?.[0]?.versions
      if (after !== undefined && now?.length === 1 && normalizedVersion(now[0].version_id) === publishedVersion) break
      after = undefined
      await new Promise(done => setTimeout(done, 1000))
    }
    assert.deepEqual(after, observed, 'the slot no longer reports its pinned identity; investigate before any control')
    return { slotId, reportedVersion: observed.workerVersionId, reportedCommit, priorDeployedVersion: deployedVersion,
      publishedVersion, sourceHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim(),
      uncommittedFiles: execFileSync('git', ['status', '--porcelain'], { cwd: source, encoding: 'utf8' }).split('\n').filter(Boolean).length }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [slotId, reportedCommit, account = process.env.CLOUDFLARE_ACCOUNT_ID] = process.argv.slice(2)
  console.log(JSON.stringify(await hotfixRuntimeIdentity({ slotId, reportedCommit, account }), null, 2))
}
