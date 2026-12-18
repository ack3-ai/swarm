import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { codexSubscriptionLimits, claudeSubscriptionLimits,
  validSubscriptionLimits } from '../container/subscription-limits.mjs'
import { readCodexSubscription } from '../container/codex-subscription.mjs'

const at = '2026-10-20T12:00:00.000Z'
const now = Date.parse(at)
test('Codex and Claude normalize native quota into the same units without inventing absent quota', () => {
  const codex = codexSubscriptionLimits({ rateLimitsByLimitId: { codex: {
    primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: now / 1000 + 300 },
  } } }, at)
  const claude = claudeSubscriptionLimits({ utilization: 0.75, rateLimitType: 'five_hour',
    resetsAt: now / 1000 + 300, status: 'allowed_warning' }, at)
  assert.equal(codex.windows[0].usedPercent, claude.windows[0].usedPercent)
  assert.equal(codex.windows[0].resetsAt, '2026-10-20T12:05:00.000Z')
  for (const snapshot of [codex, claude]) {
    assert.ok(validSubscriptionLimits(snapshot))
  }
  assert.equal(codexSubscriptionLimits({}, at).windows.length, 0)
  assert.equal(claudeSubscriptionLimits({ status: 'rejected' }, at).exhausted, true)
  assert.equal(validSubscriptionLimits({ ...codex, windows: [{ ...codex.windows[0], usedPercent: -5 }] }), false)
})

test('Codex quota probe uses native initialize/read protocol, bounds errors and kills its child', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'swarm-codex-quota-'))
  try {
    const script = join(dir, 'server.mjs')
    await writeFile(script, `
      import readline from 'node:readline';
      let initialized = false;
      for await (const line of readline.createInterface({ input: process.stdin })) {
        const m = JSON.parse(line);
        if (m.method === 'initialized') initialized = true;
        if (m.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
        if (m.method === 'account/rateLimits/read' && initialized)
          process.stdout.write(JSON.stringify({ id: 2, result: { rateLimits: {
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 2000000000 }
          } } }) + '\\n');
      }
    `)
    const quota = await readCodexSubscription({ PATH: process.env.PATH, HOME: dir },
      { command: process.execPath, prefix: [script], timeoutMs: 1000 })
    assert.equal(quota.exhausted, true)
    const unknown = await readCodexSubscription({}, { command: '/does-not-exist', timeoutMs: 100 })
    assert.deepEqual(unknown.windows, [])
    assert.equal(unknown.exhausted, false)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

// Claude SDK 0.3.304 sends rate_limit_info with top-level status, resetsAt and rateLimitType but no top-level
// utilization; the per-window values sit in an undeclared unifiedWindows map (seen live, round 4).
const fiveHour = now / 1000 + 3_600, sevenDay = now / 1000 + 86_400
const liveInfo = (status = 'allowed', extra = {}) => ({ status, resetsAt: fiveHour, rateLimitType: 'five_hour',
  unifiedWindows: { five_hour: { utilization: 0.67, resetsAt: fiveHour }, seven_day: { utilization: 0.21, resetsAt: sevenDay } }, ...extra })

test('Claude readings fill usedPercent from unifiedWindows and add every other window', () => {
  const limits = claudeSubscriptionLimits(liveInfo(), at)
  assert.deepEqual(limits, { provider: 'claude', observedAt: at, exhausted: false, windows: [
    { name: 'five_hour', usedPercent: 0.67 * 100, resetsAt: '2026-10-20T13:00:00.000Z' },
    { name: 'seven_day', usedPercent: 0.21 * 100, resetsAt: '2026-10-21T12:00:00.000Z' },
  ] })
  assert.ok(validSubscriptionLimits(limits))
  // A top-level utilization still wins for the rateLimitType window.
  assert.equal(claudeSubscriptionLimits(liveInfo('allowed', { utilization: 0.5 }), at).windows[0].usedPercent, 50)
  // Without a top-level reset, a reading that is not a rejection takes the window's own reset.
  assert.equal(claudeSubscriptionLimits(liveInfo('allowed', { resetsAt: undefined }), at).windows[0].resetsAt, '2026-10-20T13:00:00.000Z')
  // unifiedWindows is undeclared, so untrusted: bad names are skipped, bad values become null, at most 16 windows.
  const odd = claudeSubscriptionLimits({ status: 'allowed', rateLimitType: 'five_hour', unifiedWindows: {
    five_hour: { utilization: 1.5, resetsAt: 'soon' }, 'bad name!': { utilization: 0.1 }, extra: 'x',
    ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`w${index}`, { utilization: 0.1 }])) } }, at)
  assert.deepEqual(odd.windows.slice(0, 3), [{ name: 'five_hour', usedPercent: null, resetsAt: null },
    { name: 'extra', usedPercent: null, resetsAt: null }, { name: 'w0', usedPercent: 0.1 * 100, resetsAt: null }])
  assert.equal(odd.windows.length, 16)
  assert.ok(validSubscriptionLimits(odd))
  for (const unifiedWindows of [null, [], 'x', 5]) {
    assert.deepEqual(claudeSubscriptionLimits({ status: 'allowed', rateLimitType: 'five_hour', unifiedWindows }, at).windows,
      [{ name: 'five_hour', usedPercent: null, resetsAt: null }])
  }
})

test('the Claude quota wait reads the same rejection and reset as before', () => {
  // The parser before unifiedWindows support, kept here as the reference for what claude-runner.mjs reads.
  const percent = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
  const before = info => {
    const used = typeof info?.utilization === 'number' ? info.utilization * 100 : null
    return { exhausted: info?.status === 'rejected', windows: info?.rateLimitType ? [{ name: info.rateLimitType,
      usedPercent: percent(used) ? used : null,
      resetsAt: typeof info.resetsAt === 'number' ? new Date(info.resetsAt * 1000).toISOString() : null }] : [] }
  }
  // claude-runner.mjs: rejected = limits.exhausted ? { resetAt: Date.parse(limits.windows[0]?.resetsAt ?? '') } : null
  const wait = limits => limits.exhausted ? Date.parse(limits.windows[0]?.resetsAt ?? '') : null
  const shapes = [liveInfo('rejected'), liveInfo('allowed'), liveInfo('allowed_warning'),
    liveInfo('rejected', { resetsAt: undefined }), liveInfo('rejected', { rateLimitType: undefined }),
    liveInfo('rejected', { rateLimitType: undefined, resetsAt: undefined }), liveInfo('rejected', { utilization: 1 }),
    { status: 'rejected' }, { status: 'rejected', resetsAt: fiveHour, rateLimitType: 'seven_day' }, undefined, null]
  for (const info of shapes) {
    const limits = claudeSubscriptionLimits(info, at)
    assert.equal(limits.exhausted, before(info).exhausted)
    assert.ok(Object.is(wait(limits), wait(before(info))), JSON.stringify(info))
    if (limits.exhausted) assert.deepEqual({ ...limits.windows[0], usedPercent: null }, before(info).windows[0] === undefined
      ? { usedPercent: null } : { ...before(info).windows[0], usedPercent: null })
  }
  assert.equal(wait(claudeSubscriptionLimits(liveInfo('rejected'), at)), fiveHour * 1000)
})
