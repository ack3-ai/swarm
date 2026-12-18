import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { timeLeftMessage } from '../container/time-left.mjs'
import { completedWaitReader } from '../container/subscription-limits.mjs'

const start = Date.parse('2026-11-24T10:00:00Z')
const at = minutes => start + minutes * 60_000
const budget = { startedAt: '2026-11-24T10:00:00.000Z', minutes: 120 }

test('ack3-time-left reports elapsed and remaining time, then asks to wrap up and to finish', () => {
  assert.equal(timeLeftMessage(budget, at(42)), 'Time budget: 120 min. Elapsed: 42 min. Left: 78 min.')
  // A fifth of 120 minutes is 24: wrap-up starts with 24 minutes left.
  assert.match(timeLeftMessage(budget, at(96)), /Left: 24 min\.\nWrap up now: start no new leads/)
  assert.doesNotMatch(timeLeftMessage(budget, at(95)), /Wrap up/)
  assert.match(timeLeftMessage(budget, at(130)), /Left: 0 min\.\nTime is up/)
  // Short budgets still get at least 10 minutes to wrap up.
  assert.match(timeLeftMessage({ ...budget, minutes: 30 }, at(20)), /Wrap up now/)
  assert.match(timeLeftMessage({ startedAt: 'not a date', minutes: 30 }, at(1)), /invalid/)
})

test('ack3-time-left runs as an extensionless command, as the image installs it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ack3-time-left-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = join(dir, 'ack3-time-left')
  copyFileSync(new URL('../container/time-left.mjs', import.meta.url), command)
  // The image installs it next to subscription-limits.mjs, which it imports.
  copyFileSync(new URL('../container/subscription-limits.mjs', import.meta.url), join(dir, 'subscription-limits.mjs'))
  // No /control/time-budget.json on a developer machine or in CI.
  assert.equal(execFileSync(process.execPath, [command], { encoding: 'utf8' }).trim(), 'This task has no time budget.')
})

test('subscription quota waits do not count against the time budget', () => {
  // 100 minutes after the start, 40 of them waiting for a quota reset: 60 minutes of work.
  assert.equal(timeLeftMessage(budget, at(100), 40 * 60_000),
    'Time budget: 120 min. Elapsed: 60 min (not counting 40 min of subscription waits). Left: 60 min.')
  assert.equal(timeLeftMessage(budget, at(42), 0), 'Time budget: 120 min. Elapsed: 42 min. Left: 78 min.')
  assert.equal(timeLeftMessage(budget, at(42), -5), 'Time budget: 120 min. Elapsed: 42 min. Left: 78 min.')
  assert.equal(timeLeftMessage(budget, at(42), 'x'), 'Time budget: 120 min. Elapsed: 42 min. Left: 78 min.')
})

test('the runner reads completed waits from either stream, line by line', () => {
  const read = completedWaitReader()
  const wait = { provider: 'claude', sessionId: 'session-1234', startedAt: '2026-12-07T10:00:00.000Z',
    resumedAt: '2026-12-07T10:40:00.000Z', resetsAt: '2026-12-07T10:39:00.000Z' }
  const line = JSON.stringify({ type: 'subscription_wait', wait })
  assert.deepEqual(read(line.slice(0, 20)), [])
  assert.deepEqual(read(`${line.slice(20)}\n{"type":"subscription_wait_started"}\n`), [wait])
  assert.deepEqual(read(`${JSON.stringify({ type: 'subscription_wait', wait: { ...wait, resumedAt: 'never' } })}\n`), [])
})
