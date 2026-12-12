import type { DurableKey, Uuid, WikiNodeRef } from '../../../durable/durable-types.js';
import type { BlueprintLayer, BlueprintSources, NodeDepth, NodeRef } from '../domain/blueprint.js';
import type { BlueprintArtifact } from '../domain/blueprint.js';
import type { EnterScenarioAResult } from './ineligibility-port.js';
import type { MatchedProfileSnapshot } from '../domain/profile-snapshot.js';

export const APPLICATION_STATUSES = [
  'PAID_RESOLVING_REQ',
  'OPS_REVIEW_REQ',
  'COLLECTING_DOCS',
  'READY_TO_SUBMIT',
  'SUBMITTED',
  'DECISION_RECEIVED',
  'HANDED_OVER',
  'SWAPPED_CLOSED',
  'CANCELLED_INELIGIBLE',
  'EXPIRED_MISSED_DEADLINE',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];
/** A status answer of a CAS that may find no row at all. */
export type ApplicationStatusOrMissing = ApplicationStatus | 'MISSING';

export function parseApplicationStatus(raw: string): ApplicationStatus {
  const found = APPLICATION_STATUSES.find((x) => x === raw);
  if (found === undefined) throw new RangeError('unknown application status');
  return found;
}

/**
 * The durable face of an application (TECH_CONSULT-18 1.3): what WF-02 body may branch on and what its steps may return.
 * Opaque ids, an enum, flags and counters; never the snapshot.
 */
export interface BlueprintHead {
  readonly applicationId: Uuid;
  readonly orderId: Uuid;
  readonly orderItemId: Uuid;
  readonly status: ApplicationStatus;
  readonly hasSnapshot: boolean;
  readonly profileVersion: number | null;
  readonly pricedProfileVersion: number | null;
}

/**
 * One wiki node as the workflow body sees it: `nodeId` is the wiki row id (a node KEY such as `PL:AZ:AZ:ATTESTAT:2027` encodes
 * citizenship and diploma and must not be persisted).
 */
export interface DurableNodeRef {
  readonly layer: BlueprintLayer;
  readonly nodeId: WikiNodeRef;
  readonly version: number;
  readonly depth: NodeDepth;
}

/** What WF-02 needs to know about one application; read inside a step closure only, never persisted, never trusted past a CAS. */
export interface ApplicationFacts {
  readonly id: Uuid;
  readonly applicantId: string;
  readonly orderId: Uuid;
  readonly orderItemId: Uuid;
  readonly status: ApplicationStatus;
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
  /** `INSERT ... ON CONFLICT DO NOTHING` of one inbox row per node version (the adapter maps each node id back to its node key): the curator is the sole writer of the wiki. */
  requestVerify(facts: ApplicationFacts, refs: readonly DurableNodeRef[]): Promise<void>;
}

export type ApplyOutcome =
  | { readonly kind: 'APPLIED'; readonly status: 'COLLECTING_DOCS' | 'READY_TO_SUBMIT' }
  | { readonly kind: 'NOT_RESOLVING'; readonly status: ApplicationStatusOrMissing };

export interface OrderSiblingState {
  readonly total: number;
  /** Applications that finished WF-02 (ready, ops review, ineligible) vs still resolving. */
  readonly settled: number;
  readonly ready: readonly Uuid[];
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
  readonly status: ApplicationStatusOrMissing;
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
  loadFacts(applicationId: Uuid): Promise<ApplicationFacts | null>;
  /** The durable face of {@link loadFacts}: the only read the workflow body may keep. */
  loadHead(applicationId: Uuid): Promise<BlueprintHead | null>;
  /** The application's current status, `null` when it does not exist (a timer handler's gate). */
  statusOf(applicationId: string): Promise<string | null>;
  /** The stored artifact of a composite key at a wiki-version hash and compiler version (id + merged payload in one read), or `null`. */
  findBlueprint(
    compositeKey: string,
    versionsHash: string,
    compilerVersion: number,
  ): Promise<{ readonly id: Uuid; readonly payload: BlueprintArtifact['payload'] } | null>;
  /** Insert-or-get of the immutable artifact (`ON CONFLICT DO NOTHING`), returns its id. */
  persistBlueprint(artifact: BlueprintArtifact, specId: string, originRuleId: string): Promise<Uuid>;
  /** ELIGIBLE / WITH_CONDITIONS: one transaction (slot groups, checklist, links, deadline timers, status). */
  applyEligible(args: {
    readonly applicationId: Uuid;
    readonly blueprintId: Uuid;
    readonly verdict: 'ELIGIBLE' | 'ELIGIBLE_WITH_CONDITIONS';
    readonly conditions: readonly string[];
  }): Promise<ApplyOutcome>;
  /** INELIGIBLE: remember which blueprint decided it (only while the application is still resolving / in ops review). */
  linkBlueprint(applicationId: Uuid, blueprintId: Uuid): Promise<void>;
  recordIneligibleReasons(applicationId: Uuid, reasons: readonly string[]): Promise<void>;
  /** CAS `PAID_RESOLVING_REQ -> OPS_REVIEW_REQ`; `moved: false` when the application is no longer resolving (with its status). */
  markOpsReview(applicationId: Uuid): Promise<OpsReviewMove>;
  scheduleConsolidatedNotice(orderId: Uuid, runAt: Date): Promise<void>;
  /** WF-21 `BLUEPRINT_COLD_ESCALATE`: one timer per application (its dedupe key), armed when WF-02 first waits on a cold Wiki. */
  scheduleColdEscalation(applicationId: Uuid, runAt: Date): Promise<void>;
  cancelConsolidatedNotice(orderId: Uuid): Promise<ConsolidatedCancel>;
  siblings(orderId: Uuid): Promise<OrderSiblingState>;
}

export type NoticeRequest =
  | {
      readonly kind: 'CHECKLIST_READY';
      readonly dedupeKey: DurableKey;
      readonly applicationIds: readonly Uuid[];
    }
  /**
   * The immediate Scenario A notice, sent once when the item enters `CREDITED_INELIGIBLE` (TECH_CONSULT-12 MEDIUM-2).
   * `zeroCash` (Q5 / M11): there is no choice to make and no reminder timer, so it carries the title only (Q2).
   */
  | {
      readonly kind: 'SCENARIO_A_GENERIC';
      readonly dedupeKey: DurableKey;
      readonly orderItemId: Uuid;
      readonly zeroCash: boolean;
    }
  /** WF-07: the 48 h reminder, sent only while the choice is still pending. */
  | { readonly kind: 'SCENARIO_A_REMINDER'; readonly dedupeKey: DurableKey; readonly orderItemId: Uuid }
  /** Every mandatory document of the application is validated (WF-04 moved it to READY_TO_SUBMIT). */
  | { readonly kind: 'READY_TO_SUBMIT'; readonly dedupeKey: DurableKey; readonly applicationId: Uuid }
  /** A document was rejected or needs a human glance: tell the applicant what to fix. */
  | { readonly kind: 'DOC_ISSUE'; readonly dedupeKey: DurableKey; readonly documentId: Uuid }
  /** WF-21 `PORTAL_CHECK_7D`: look at the university portal / the personal inbox (sent only while the reminder is still wanted). */
  | { readonly kind: 'PORTAL_CHECK_REMINDER'; readonly dedupeKey: DurableKey; readonly applicationId: Uuid }
  /** WF-21 `DEADLINE_14D` / `DEADLINE_72H` / `APP_DEADLINE`: sent only while the application is still unsubmitted. */
  | {
      readonly kind: 'DEADLINE';
      readonly which: '14D' | '72H' | 'APP';
      readonly dedupeKey: DurableKey;
      readonly applicationId: Uuid;
    }
  /** WF-21 `VAULT_PURGE_WARNING_7D`: the applicant's vault documents are deleted in 7 days (`purgeEpoch`: epoch seconds of the clock; a number crosses the durable boundary, a free string may not). */
  /**
   * The Wiki's verified tuition moved a little after payment (not a material change): the applicant is told. The figures are public Wiki
   * facts (the buyer's own budget never enters a notice or the durable store).
   */
  | {
      readonly kind: 'UNI_UPDATE';
      readonly dedupeKey: DurableKey;
      readonly applicationId: Uuid;
      readonly fromTuitionEur: number;
      readonly toTuitionEur: number;
    }
  | {
      readonly kind: 'VAULT_PURGE_NOTICE';
      readonly dedupeKey: DurableKey;
      readonly applicantId: Uuid;
      readonly purgeEpoch: number;
    };

/** Starts the durable WF-07 notice sender under the request's dedupe key (a second start of the same key joins it). */
export interface NoticePort {
  send(request: NoticeRequest): Promise<void>;
}

export type EnterIneligibility = (
  applicationId: string,
  expectedProfileVersion: number,
) => Promise<EnterScenarioAResult>;
