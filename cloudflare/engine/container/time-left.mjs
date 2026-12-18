#!/usr/bin/env node
// ack3-time-left: the research task's time budget (researchTimeBudgetMinutes), from the file the Worker writes at launch.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { TIME_BUDGET_WAITS_PATH } from './subscription-limits.mjs'

export const TIME_BUDGET_PATH = '/control/time-budget.json'

/** The message for a budget started at `startedAt` (ISO) of `minutes`, at `now` (ms). Subscription quota
 * waits (`waitedMs`, recorded by the root runner) do not count: the agent could not work during them. */
export function timeLeftMessage(budget, now = Date.now(), waitedMs = 0) {
  const started = Date.parse(budget?.startedAt)
  const minutes = budget?.minutes
  if (!Number.isFinite(started) || !Number.isSafeInteger(minutes) || minutes < 1) return 'The time budget file is invalid; keep working and submit when done.'
  const waited = Number.isSafeInteger(waitedMs) && waitedMs > 0 ? waitedMs : 0
  const elapsed = Math.max(0, Math.floor((now - started - waited) / 60_000))
  const left = minutes - elapsed
  // Wrap-up starts with a fifth of the budget left, and never later than 10 minutes before the end.
  const wrapUp = Math.max(10, Math.round(minutes / 5))
  const paused = Math.floor(waited / 60_000)
  const line = `Time budget: ${minutes} min. Elapsed: ${elapsed} min${paused > 0 ? ` (not counting ${paused} min of subscription waits)` : ''}. Left: ${Math.max(0, left)} min.`
  if (left <= 0) return `${line}\nTime is up: finish the report and submission now with what you have, then run ack3-submit.`
  if (left <= wrapUp) return `${line}\nWrap up now: start no new leads. Write up what you found, record open leads with what is left to test, and run ack3-submit.`
  return line
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let budget
  try {
    budget = JSON.parse(readFileSync(TIME_BUDGET_PATH, 'utf8'))
  } catch {
    console.log('This task has no time budget.')
    process.exit(0)
  }
  let waitedMs = 0
  try { waitedMs = JSON.parse(readFileSync(TIME_BUDGET_WAITS_PATH, 'utf8')).waitedMs } catch {}
  console.log(timeLeftMessage(budget, Date.now(), waitedMs))
}
