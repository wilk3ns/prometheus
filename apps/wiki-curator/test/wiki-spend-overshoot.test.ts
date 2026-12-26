import { describe, expect, it } from 'vitest';
import { ROUTES } from '@prometheus/ai';
import { CRAWL_RUN_LIMITS } from '../src/ops/crawl-run-executor.js';

/**
 * [ENG-T8 P8a, architect ruling M-7][guardrails: G8 the Wiki's rolling 24 h cap of USD 100] `econ.wiki_spend_gate()` is advisory: runs admitted together can pass it together. The overshoot it
 * allows is bounded by what the executor admits at once times the per-call cap of the route it runs: 2 target runs at the deep-verify cap and 1 seasonal build at the baseline cap = USD 1.03.
 * A change to either limit or to a cap fails here until the bound (and the ruling) is revisited. Buyer-driven serve-verify-requests and the operator CLI never ask the gate (their spend is counted).
 */
const WIKI_SPEND_OVERSHOOT_BOUND_USD = 1.03;

describe('[ENG-T8 P8a][M-7] the parallel overshoot of the Wiki spend gate is bounded and recorded', () => {
  it('the admitted runs times their per-call caps equal the recorded bound', () => {
    const deepCaps = Object.values(ROUTES)
      .filter((r) => r.subsystem === 'WIKI_DEEP_VERIFY')
      .map((r) => r.costCapUsd);
    const bound =
      CRAWL_RUN_LIMITS.maxConcurrentCrawlTarget * Math.max(...deepCaps) +
      CRAWL_RUN_LIMITS.maxConcurrentSeasonalBuild * ROUTES['RTE-wiki.baseline_extract'].costCapUsd;
    expect(bound).toBeCloseTo(WIKI_SPEND_OVERSHOOT_BOUND_USD, 9);
  });
  it('FAILING CONTROL: a third concurrent target run would break the recorded bound', () => {
    const wider = (CRAWL_RUN_LIMITS.maxConcurrentCrawlTarget + 1) * 0.5 + 0.03;
    expect(wider).not.toBeCloseTo(WIKI_SPEND_OVERSHOOT_BOUND_USD, 9);
  });
});
