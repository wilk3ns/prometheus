import type { Uuid } from '../../../durable/durable-types.js';

/**
 * The seam between the Blueprint Compiler (WF-02, ENG-T5 4.1: decides that an application is INELIGIBLE) and the
 * money side (commerce: turns the item into `CREDITED_INELIGIBLE`, the Scenario A choice and its 48 h reminder). `apps`
 * owns the port, commerce implements it, the composition root wires it, so `apps` never imports `commerce`.
 */
export interface EnterScenarioAInput {
  readonly applicationId: Uuid;
  /** The `profile_version` the verdict was computed against; it must equal the one frozen on the application (M12). */
  readonly expectedProfileVersion: number;
}

export type ScenarioAStaleReason =
  'APP_NOT_RESOLVING' | 'ITEM_NOT_ACTIVE' | 'PROFILE_DRIFT' | 'SNAPSHOT_MISSING';

export type EnterScenarioAResult =
  | { readonly kind: 'CHOICE_PENDING'; readonly itemId: Uuid }
  /** M11: nothing to refund or credit (`E - Pb <= 0`): the item stays `CREDITED_INELIGIBLE`, no choice, no timer. */
  | { readonly kind: 'ZERO_CASH'; readonly itemId: Uuid }
  /**
   * The verdict was already entered (a replay after a commit whose answer was lost): same item, `zeroCash` as at entry
   * (`E - Pb <= 0`, independent of what the item became since). Nothing was written.
   */
  | { readonly kind: 'ALREADY_ENTERED'; readonly itemId: Uuid; readonly zeroCash: boolean }
  /** The verdict no longer applies (swapped, already settled, replayed, profile changed): nothing was written. */
  | { readonly kind: 'STALE'; readonly reason: ScenarioAStaleReason }
  | { readonly kind: 'NOT_FOUND' };

export interface IneligibilityPort {
  /** Idempotent: a replay answers `ALREADY_ENTERED`, a verdict that lost a race with a swap `STALE`; neither changes anything. */
  enterScenarioA(input: EnterScenarioAInput): Promise<EnterScenarioAResult>;
}
