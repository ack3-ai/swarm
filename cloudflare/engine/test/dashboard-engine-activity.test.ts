import { expect, it } from 'vitest'
import { dashboardEngineActivity } from '../src/dashboard-engine-activity.js'

const event = (sequence: number, type: string, payload: unknown) => ({
  sequence, type, at: `2026-12-17T12:${String(sequence).padStart(2, '0')}:00.000Z`, payload, previousDigest: null, digest: 'd',
})

it('describes the newest saved engine steps and the running agents', () => {
  const activity = dashboardEngineActivity({
    journal: [
      event(1, 'run.started', { cursor: { stageIndex: 0, waveIndex: 0 } }),
      event(2, 'stage.ended', { from: 'negative-review', to: 'verification', reason: 'stage-complete' }),
      event(3, 'task.accepted', { artifact: { stageId: 'verification', waveId: 'verification', taskId: 'verifier' } }),
      event(4, 'task.attempt-rejected', { stageId: 'verification', waveId: 'verification', taskId: 'verifier', attempt: 1,
        diagnostics: ['sandbox agent process failed (1) before writing result'] }),
      event(5, 'something.new', null),
    ],
    inFlightAgentAttempts: [{ stageId: 'verification', waveId: 'verification', taskId: 'verifier', attempt: 2,
      admittedAt: '2026-12-17T12:45:17.300Z' }] as any,
  }, 4)
  expect(activity.inFlight).toEqual([{ stageId: 'verification', waveId: 'verification', taskId: 'verifier', attempt: 2,
    admittedAt: '2026-12-17T12:45:17.300Z' }])
  expect(activity.events.map(item => item.label)).toEqual(['Stage ended', 'Result accepted', 'Attempt rejected', 'something.new'])
  expect(activity.events[0]).toMatchObject({ detail: 'negative-review → verification (stage-complete)' })
  expect(activity.events[1]).toMatchObject({ stageId: 'verification', taskId: 'verifier' })
  expect(activity.events[2]).toMatchObject({ attempt: 1, detail: 'sandbox agent process failed (1) before writing result' })
})
