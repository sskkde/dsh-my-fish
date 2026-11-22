import type { ContractAudience, ExpressionSample } from '../ports.js'

/**
 * P0 deterministic expression selector (R4 详案 §8.3): at most 3 approved, audience-matched, currently-valid samples
 * by a stable rule. No vector ranking, no extra LLM call, no F14 fine ranking — that stays a closed P1 feature.
 */
export const SELECTOR_MAX_SAMPLES = 3

export function selectApprovedForView(
  samples: readonly ExpressionSample[],
  view: { audience: ContractAudience; revokedSourceIds?: readonly string[] },
  options: { max?: number } = {},
): readonly ExpressionSample[] {
  const max = options.max ?? SELECTOR_MAX_SAMPLES
  const revoked = new Set(view.revokedSourceIds ?? [])
  return Object.freeze(
    samples
      .filter((sample) =>
        sample.review === 'approved'
        && sample.audience === view.audience
        && !revoked.has(sample.source_ref.id))
      .sort((a, b) => a.sample_id < b.sample_id ? -1 : a.sample_id > b.sample_id ? 1 : 0)
      .slice(0, max),
  )
}
