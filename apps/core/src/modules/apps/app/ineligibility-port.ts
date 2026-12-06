/**
 * The seam between the Blueprint Compiler (WF-02, M-B of ENG-T5: decides that an application is INELIGIBLE) and the
 * money side (commerce: turns the item into `CREDITED_INELIGIBLE`, the Scenario A choice and its 48 h reminder). `apps`
 * owns the port, commerce implements it, the composition root wires it, so `apps` never imports `commerce`.
 */
export interface EnterScenarioAInput {
  readonly applicationId: string;
  /** The `profile_version` the verdict was computed against; it must equal the one frozen on the application (M12). */
  readonly expectedProfileVersion: number;
}

export type ScenarioAStaleReason = 'APP_NOT_RESOLVING' | 'ITEM_NOT_ACTIVE' | 'PROFILE_DRIFT';

export type EnterScenarioAResult =
  | { readonly kind: 'CHOICE_PENDING'; readonly itemId: string }
  /** M11: nothing to refund or credit (`E - Pb <= 0`): the item stays `CREDITED_INELIGIBLE`, no choice, no timer. */
  | { readonly kind: 'ZERO_CASH'; readonly itemId: string }
  /** The verdict no longer applies (swapped, already settled, replayed, profile changed): nothing was written. */
  | { readonly kind: 'STALE'; readonly reason: ScenarioAStaleReason }
  | { readonly kind: 'NOT_FOUND' };

export interface IneligibilityPort {
  /** Idempotent: a replay, or a verdict that lost a race with a swap, answers `STALE` and changes nothing. */
  enterScenarioA(input: EnterScenarioAInput): Promise<EnterScenarioAResult>;
}
