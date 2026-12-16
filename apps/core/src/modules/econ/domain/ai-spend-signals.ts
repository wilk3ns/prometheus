/**
 * The two per-call AI cost signals WF-15 pages on (T8 P8a; the router and the voice meter only LOG them, so a restart or a missing log shipper lost the page). Both are pure facts over the cost ledger
 * and the call budgets of the last 24 hours, measured by the database clock; neither moves a breaker state or a flag, they raise one P1 per call (a human decides). No model is involved.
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
