import type { TaskDefinition } from './contracts.js'

type CostRates = NonNullable<NonNullable<TaskDefinition['connection']>['costRates']>

interface PricedUsage {
  inputTokens: number
  rawInputTokens?: number
  cachedInputTokens?: number
  cacheAccountingComplete?: boolean
  costAccountingComplete?: boolean
  outputTokens: number
  costUsd: number
}

/**
 * A DSH receipt whose cache samples are incomplete records $0 (container/dsh-cost.mjs), which can hide a
 * large part of an audit's API spend. Price it from the counts it has at the sealed rate card: input
 * not known to be a cache read is priced as uncached, so the estimate errs high. It stays marked incomplete.
 */
export function withEstimatedCost<T extends PricedUsage>(usage: T, rates: CostRates | undefined): T {
  if (rates === undefined || usage.costUsd !== 0 || usage.costAccountingComplete !== false
    || usage.cacheAccountingComplete !== false) return usage
  const input = usage.rawInputTokens ?? usage.inputTokens
  const cached = Math.min(usage.cachedInputTokens ?? 0, input)
  if (![input, cached, usage.outputTokens].every(value => Number.isSafeInteger(value) && value >= 0)
    || input + usage.outputTokens === 0) return usage
  const costUsd = ((input - cached) * rates.uncachedInputUsdPerMillion + cached * rates.cachedInputUsdPerMillion
    + usage.outputTokens * rates.outputUsdPerMillion) / 1_000_000
  return { ...usage, costUsd }
}
