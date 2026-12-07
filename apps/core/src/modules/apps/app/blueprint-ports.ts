import type { BlueprintLayer, BlueprintSources, NodeRef } from '../domain/blueprint.js';
import type { BlueprintArtifact } from '../domain/blueprint.js';
import type { EnterScenarioAResult } from './ineligibility-port.js';
import type { MatchedProfileSnapshot } from '../domain/profile-snapshot.js';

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
  /** The profile version the buyer was matched and charged at (M12, TECH_CONSULT-13 Q1): `null` only for a legacy row. */
  readonly pricedProfileVersion: number | null;
  /** When that price was frozen: the as-of of the verdict (`null` with `pricedProfileVersion`). */
  readonly pricedAt: Date | null;
  readonly createdAt: Date;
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
  /** The 3-minute timer was claimed by a handler OR already fired: the order's consolidated notice is no longer ours to send. */
  readonly consolidatedTimerFired: boolean;
}

/** Result of the CAS that withdraws an order's pending `BLUEPRINT_CONSOLIDATE_3M` timer. */
export type ConsolidatedCancel =
  /** This call (or a sibling's earlier one) cancelled the still-unclaimed timer: the caller sends the one consolidated notice. */
  | 'CANCELLED'
  /** The order never armed the timer (all nodes were warm): the caller sends the one consolidated notice. */
  | 'NO_TIMER'
  /** A handler claimed or fired it first: it notifies the applications it saw, a later one is told individually. */
  | 'LOST';

/** Outcome of the `PAID_RESOLVING_REQ -> OPS_REVIEW_REQ` CAS: `status` is the status AFTER the attempt. */
export interface OpsReviewMove {
  readonly moved: boolean;
  readonly status: string;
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
  /** The application's current status, `null` when it does not exist (a timer handler's gate). */
  statusOf(applicationId: string): Promise<string | null>;
  /** The stored artifact of a composite key at a wiki-version hash and compiler version (id + merged payload in one read), or `null`. */
  findBlueprint(
    compositeKey: string,
    versionsHash: string,
    compilerVersion: number,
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
  /** CAS `PAID_RESOLVING_REQ -> OPS_REVIEW_REQ`; `moved: false` when the application is no longer resolving (with its status). */
  markOpsReview(applicationId: string): Promise<OpsReviewMove>;
  scheduleConsolidatedNotice(orderId: string, runAt: Date): Promise<void>;
  cancelConsolidatedNotice(orderId: string): Promise<ConsolidatedCancel>;
  siblings(orderId: string): Promise<OrderSiblingState>;
}

export type NoticeRequest =
  | {
      readonly kind: 'CHECKLIST_READY';
      readonly dedupeKey: string;
      readonly applicationIds: readonly string[];
    }
  /**
   * The immediate Scenario A notice, sent once when the item enters `CREDITED_INELIGIBLE` (TECH_CONSULT-12 MEDIUM-2).
   * `zeroCash` (Q5 / M11): there is no choice to make and no reminder timer, so it carries the title only (Q2).
   */
  | {
      readonly kind: 'SCENARIO_A_GENERIC';
      readonly dedupeKey: string;
      readonly orderItemId: string;
      readonly zeroCash: boolean;
    }
  /** WF-07: the 48 h reminder, sent only while the choice is still pending. */
  | { readonly kind: 'SCENARIO_A_REMINDER'; readonly dedupeKey: string; readonly orderItemId: string }
  /** Every mandatory document of the application is validated (WF-04 moved it to READY_TO_SUBMIT). */
  | { readonly kind: 'READY_TO_SUBMIT'; readonly dedupeKey: string; readonly applicationId: string }
  /** A document was rejected or needs a human glance: tell the applicant what to fix. */
  | { readonly kind: 'DOC_ISSUE'; readonly dedupeKey: string; readonly documentId: string }
  /** WF-21 `PORTAL_CHECK_7D`: look at the university portal / the personal inbox (sent only while the reminder is still wanted). */
  | { readonly kind: 'PORTAL_CHECK_REMINDER'; readonly dedupeKey: string; readonly applicationId: string };

/** Starts the durable WF-07 notice sender under the request's dedupe key (a second start of the same key joins it). */
export interface NoticePort {
  send(request: NoticeRequest): Promise<void>;
}

export type EnterIneligibility = (
  applicationId: string,
  expectedProfileVersion: number,
) => Promise<EnterScenarioAResult>;
