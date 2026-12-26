/**
 * The two per-call AI cost signals WF-15 pages on (T8 P8a; the router and the voice meter only LOG them, so a restart or a missing log shipper lost the page). Both are pure facts over the cost ledger
 * and the call budgets of the last 24 hours, measured by the database clock; neither moves a breaker state or a flag, they page P1 (a human decides), capped by {@link spendPaging}. No model is involved.
 *
 *   AI_BUDGET_OVERSPEND        a call whose BOOKED cost (the sum of every ledger row of its key: a hedge leg that lost is booked too) is above the cap of its `call_budget` row. The budget row itself is clamped at
 *                              that cap, so only the ledger shows the difference.
 *   VOICE_CALL_BUDGET_BREACH   a voice call whose booked cost (platform minutes plus agent LLM) is above the per-call ceiling of GR-CB-008 (USD 0.79).
 */
export const VOICE_CALL_CEILING_USD = 0.79;

export interface CallSpend {
  /** The call key of the ledger rows (a voice, Wiki or intake call): an id, never a person's data. */
  readonly callKey: string;
  /** The booked cost of the key in the window, in USD. */
  readonly bookedUsd: number;
  /** The cap of the key's budget row; `null` when the key has none. */
  readonly capUsd: number | null;
}

export interface SpendSignal {
  readonly callKey: string;
  readonly bookedUsd: number;
  readonly limitUsd: number;
}

/** Budgeted calls booked above their own cap. A call without a budget row has no cap to exceed (the Wiki gate counts it separately). */
export function overspentCalls(calls: readonly CallSpend[]): readonly SpendSignal[] {
  return calls
    .filter((c): c is CallSpend & { capUsd: number } => c.capUsd !== null && c.bookedUsd > c.capUsd)
    .map((c) => ({ callKey: c.callKey, bookedUsd: c.bookedUsd, limitUsd: c.capUsd }))
    .sort(byKey);
}

/** Voice calls booked above the per-call ceiling. */
export function voiceCallBreaches(calls: readonly CallSpend[]): readonly SpendSignal[] {
  return calls
    .filter((c) => c.bookedUsd > VOICE_CALL_CEILING_USD)
    .map((c) => ({ callKey: c.callKey, bookedUsd: c.bookedUsd, limitUsd: VOICE_CALL_CEILING_USD }))
    .sort(byKey);
}

const byKey = (a: SpendSignal, b: SpendSignal): number =>
  a.callKey < b.callKey ? -1 : a.callKey > b.callKey ? 1 : 0;

/**
 * The paging cap (architect ruling M-7): a flood of breaching calls must not become a flood of pages, and must not be silently cut either. Per category, over the 24-hour window:
 * up to {@link SPEND_PAGE_CAP} calls, one page per call; above it, NO new individual page but one summary. The summary is keyed by UTC day and SIZE STEP (over 10, 100, 1,000), so a flood that grows
 * pages again and the same flood seen every five minutes does not.
 */
export const SPEND_PAGE_CAP = 10;
/** The sizes a flood must exceed to be a new fact, ascending; the first is the cap. */
export const SPEND_FLOOD_STEPS = [SPEND_PAGE_CAP, 100, 1_000] as const;
export type SpendFloodStep = (typeof SPEND_FLOOD_STEPS)[number];

export interface SpendFlood {
  /** How many calls breached in the window. */
  readonly calls: number;
  /** The sum of what each booked above its limit, in USD. */
  readonly excessUsd: number;
  /** The {@link SPEND_PAGE_CAP} calls furthest above their limit, worst first (ties by key). */
  readonly worstCallKeys: readonly string[];
  /** The largest step `calls` is above. */
  readonly step: SpendFloodStep;
}

export type SpendPaging =
  | { readonly kind: 'per-call'; readonly signals: readonly SpendSignal[] }
  | { readonly kind: 'summary'; readonly flood: SpendFlood };

const excess = (s: SpendSignal): number => s.bookedUsd - s.limitUsd;

export function spendPaging(signals: readonly SpendSignal[]): SpendPaging {
  if (signals.length <= SPEND_PAGE_CAP) return { kind: 'per-call', signals };
  const worst = [...signals].sort((a, b) => excess(b) - excess(a) || byKey(a, b));
  return {
    kind: 'summary',
    flood: {
      calls: signals.length,
      excessUsd: Math.round(signals.reduce((sum, s) => sum + excess(s), 0) * 1e6) / 1e6,
      worstCallKeys: worst.slice(0, SPEND_PAGE_CAP).map((s) => s.callKey),
      step: SPEND_FLOOD_STEPS.findLast((step) => signals.length > step) ?? SPEND_PAGE_CAP,
    },
  };
}
