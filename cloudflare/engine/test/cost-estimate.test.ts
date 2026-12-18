import { expect, it } from 'vitest'
import { withEstimatedCost } from '../src/cost-estimate.js'

const rates = { uncachedInputUsdPerMillion: 0.28, cachedInputUsdPerMillion: 0.028, outputUsdPerMillion: 0.42 }
const zero = { inputTokens: 2_000_000, rawInputTokens: 2_000_000, cachedInputTokens: 1_500_000, outputTokens: 100_000,
  costUsd: 0, cacheAccountingComplete: false, costAccountingComplete: false }

it('prices a $0 receipt with incomplete cache accounting from its own counts, still marked incomplete', () => {
  const priced = withEstimatedCost(zero, rates)
  expect(priced.costUsd).toBeCloseTo((500_000 * 0.28 + 1_500_000 * 0.028 + 100_000 * 0.42) / 1_000_000, 10)
  expect(priced.costAccountingComplete).toBe(false)
  // Without a cache count, all input is priced as uncached: the estimate errs high.
  const { cachedInputTokens: _, ...uncounted } = zero
  expect(withEstimatedCost(uncounted, rates).costUsd).toBeCloseTo((2_000_000 * 0.28 + 100_000 * 0.42) / 1_000_000, 10)
})

it('leaves priced, complete, rate-less and empty receipts unchanged', () => {
  expect(withEstimatedCost({ ...zero, costUsd: 0.5 }, rates).costUsd).toBe(0.5)
  expect(withEstimatedCost({ ...zero, cacheAccountingComplete: true }, rates).costUsd).toBe(0)
  expect(withEstimatedCost(zero, undefined).costUsd).toBe(0)
  expect(withEstimatedCost({ ...zero, inputTokens: 0, rawInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, rates).costUsd).toBe(0)
})
