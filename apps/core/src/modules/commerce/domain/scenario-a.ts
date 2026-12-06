export type ScenarioAStaleReason =
  | 'APP_NOT_RESOLVING'
  | 'ITEM_NOT_ACTIVE'
  | 'PROFILE_DRIFT'
  /** The application carries no frozen snapshot (it was not created by a payment commit): an ops matter, never a drift. */
  | 'SNAPSHOT_MISSING';

/** The application statuses from which the compiler's INELIGIBLE verdict may still move money (ENG-T5 4.1). */
export const SCENARIO_A_ENTRY_APP_STATUSES: readonly string[] = ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ'];

export interface ScenarioAEntryFacts {
  readonly appStatus: string;
  /** `apps.application.order_item_id`: must be the item the caller locked. */
  readonly appItemId: string;
  readonly lockedItemId: string;
  readonly itemStatus: string;
  readonly frozenProfileVersion: number | null;
  readonly expectedProfileVersion: number;
}

/**
 * The state CAS of `enterScenarioA`, evaluated under L4 + L5: `undefined` means the verdict still applies. Pure so the
 * decision is testable and a race test can remove exactly this guard (`t5-scenario-a-entry.it.ts`).
 */
export function scenarioAStaleReason(f: ScenarioAEntryFacts): ScenarioAStaleReason | undefined {
  // The item-id comparison is defence in depth: the caller locks the item FROM `application.order_item_id`, so it holds by
  // construction. The guard that actually refuses a swap that won is the item status check below (SWAPPED_CLOSED is not ACTIVE).
  if (!SCENARIO_A_ENTRY_APP_STATUSES.includes(f.appStatus) || f.appItemId !== f.lockedItemId)
    return 'APP_NOT_RESOLVING';
  if (f.itemStatus !== 'ACTIVE') return 'ITEM_NOT_ACTIVE';
  if (f.frozenProfileVersion === null) return 'SNAPSHOT_MISSING';
  if (f.frozenProfileVersion !== f.expectedProfileVersion) return 'PROFILE_DRIFT';
  return undefined;
}

export interface ScenarioAEnteredFacts {
  readonly appStatus: string;
  readonly eligibilityVerdict: string | null;
  readonly appItemId: string;
  readonly lockedItemId: string;
}

/**
 * Commit-then-crash replay (MEDIUM-1): the application already carries the INELIGIBLE verdict of this item, whatever the
 * item became since (the applicant may even have chosen). The caller answers `ALREADY_ENTERED` instead of `STALE`, so
 * WF-02 treats the replay like the first-time result and the WF-07 notice dedupe key sends exactly one mail.
 */
export function scenarioAAlreadyEntered(f: ScenarioAEnteredFacts): boolean {
  return (
    f.appStatus === 'CANCELLED_INELIGIBLE' &&
    f.eligibilityVerdict === 'INELIGIBLE' &&
    f.appItemId === f.lockedItemId
  );
}

/** M11: nothing to refund or credit: the entitled value is fully backed by promo credit. */
export function isZeroCash(entitledEurCents: bigint, promoCreditBackedEurCents: bigint): boolean {
  return entitledEurCents - promoCreditBackedEurCents <= 0n;
}
