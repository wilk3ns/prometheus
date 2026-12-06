import type { BlueprintLayer, BlueprintSources, NodeRef } from '../domain/blueprint.js';
import type { BlueprintArtifact } from '../domain/blueprint.js';
import type { EnterScenarioAResult } from './ineligibility-port.js';
import type { MatchedProfileSnapshot } from '../infra/profile-snapshot.js';

/** What WF-02 needs to know about one application; read once, never trusted past a CAS. */
export interface ApplicationFacts {
  readonly id: string;
  readonly applicantId: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly status: string;
  readonly programId: string;
  readonly specId: string;
  readonly admissionSeason: string;
  /** `null` for an application that was not created by a payment commit (an ops matter, never compiled). */
  readonly snapshot: MatchedProfileSnapshot | null;
  /** `order.priced_inputs_json.matched_profile_version`: the profile version the buyer was matched and charged at (M12). */
  readonly pricedProfileVersion: number | null;
  readonly orderCreatedAt: Date;
}

export interface ResolvedRefs {
  readonly refs: readonly NodeRef[];
  /** Required layers for which the wiki holds no node at all (a gap WF-03 cannot fill: it verifies existing nodes only). */
  readonly missing: readonly BlueprintLayer[];
}

/** Read side of the wiki as `app_core` (SELECT only) plus the core-owned PII-free verification inbox (ADR-S-T5-01). */
export interface BlueprintWikiPort {
  resolveRefs(facts: ApplicationFacts): Promise<ResolvedRefs>;
  /** The node facts for a compile; `CHANGED` when a node moved (version / depth) since `refs` were read. */
  loadSources(
    facts: ApplicationFacts,
    refs: readonly NodeRef[],
  ): Promise<
    { readonly sources: BlueprintSources; readonly specId: string; readonly originRuleId: string } | 'CHANGED'
  >;
  /** `INSERT ... ON CONFLICT DO NOTHING` of one inbox row per node version: the curator is the sole writer of the wiki. */
  requestVerify(refs: readonly NodeRef[], season: string): Promise<void>;
}

export type ApplyOutcome =
  | { readonly kind: 'APPLIED'; readonly status: 'COLLECTING_DOCS' | 'READY_TO_SUBMIT' }
  | { readonly kind: 'NOT_RESOLVING'; readonly status: string };

export interface OrderSiblingState {
  readonly total: number;
  /** Applications that finished WF-02 (ready, ops review, ineligible) vs still resolving. */
  readonly settled: number;
  readonly ready: readonly string[];
  readonly consolidatedTimerFired: boolean;
}

export type OpsReviewReason =
  | 'SNAPSHOT_MISSING'
  | 'NODE_MISSING'
  | 'QUARANTINED'
  | 'STALLED'
  | 'PROFILE_DRIFT_INELIGIBLE'
  | 'ITEM_NOT_ACTIVE';

/** Persistence of WF-02 over `apps.*` (every write is a CAS on the application status; none is a commerce write). */
export interface BlueprintStorePort {
  loadFacts(applicationId: string): Promise<ApplicationFacts | null>;
  /** The stored artifact of a composite key at a wiki-version hash (id + merged payload in one read), or `null`. */
  findBlueprint(
    compositeKey: string,
    versionsHash: string,
  ): Promise<{ readonly id: string; readonly payload: BlueprintArtifact['payload'] } | null>;
  /** Insert-or-get of the immutable artifact (`ON CONFLICT DO NOTHING`), returns its id. */
  persistBlueprint(artifact: BlueprintArtifact, specId: string, originRuleId: string): Promise<string>;
  /** ELIGIBLE / WITH_CONDITIONS: one transaction (slot groups, checklist, links, deadline timers, status). */
  applyEligible(args: {
    readonly applicationId: string;
    readonly blueprintId: string;
    readonly verdict: 'ELIGIBLE' | 'ELIGIBLE_WITH_CONDITIONS';
    readonly conditions: readonly string[];
  }): Promise<ApplyOutcome>;
  /** INELIGIBLE: remember which blueprint decided it (only while the application is still resolving / in ops review). */
  linkBlueprint(applicationId: string, blueprintId: string): Promise<void>;
  recordIneligibleReasons(applicationId: string, reasons: readonly string[]): Promise<void>;
  /** CAS `PAID_RESOLVING_REQ -> OPS_REVIEW_REQ`; `false` when the application is no longer resolving. */
  markOpsReview(applicationId: string): Promise<boolean>;
  scheduleConsolidatedNotice(orderId: string, runAt: Date): Promise<void>;
  cancelConsolidatedNotice(orderId: string): Promise<void>;
  siblings(orderId: string): Promise<OrderSiblingState>;
}

export type NoticeRequest =
  | {
      readonly kind: 'CHECKLIST_READY';
      readonly dedupeKey: string;
      readonly applicationIds: readonly string[];
    }
  /** Q5 / M11: ZERO_CASH has no choice to make: one generic Scenario A notice, no reminder timer. */
  | { readonly kind: 'SCENARIO_A_GENERIC'; readonly dedupeKey: string; readonly orderItemId: string }
  /** WF-07: the 48 h reminder, sent only while the choice is still pending. */
  | { readonly kind: 'SCENARIO_A_REMINDER'; readonly dedupeKey: string; readonly orderItemId: string };

/** Starts the durable WF-07 notice sender under the request's dedupe key (a second start of the same key joins it). */
export interface NoticePort {
  send(request: NoticeRequest): Promise<void>;
}

export type EnterIneligibility = (
  applicationId: string,
  expectedProfileVersion: number,
) => Promise<EnterScenarioAResult>;
