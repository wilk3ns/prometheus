import type { TxScope } from '@prometheus/db';
import type { RequirementCode } from '../../../durable/durable-types.js';

/**
 * Where engineering hears of a problem only it can fix (TC-18 3.3, architect A-4): ONE ops-owned port for every module. The union is
 * closed per category and every summary is PII-free by type (public product data, ids, counts, reason codes); a new category is a
 * deliberate edit here, never a free-form record built at the call site.
 */
export type IncidentKey = string & { readonly __brand: 'IncidentKey' };

/** The only constructor of a dedupe key: `<KIND>:<subject>`, one OPEN ticket per key and origin, the core's or the ops-api's (`uq_ops_ticket_open_dedupe`). */
export function incidentKey(kind: 'REQ_UNCLASSIFIED', requirementCode: RequirementCode): IncidentKey;
export function incidentKey(kind: 'DOC_REDRIVE', documentId: string): IncidentKey;
export function incidentKey(kind: 'NOTICE_EXHAUSTED', dedupeKey: string): IncidentKey;
export function incidentKey(kind: 'BOUNCE', deliveryGroupKey: string): IncidentKey;
export function incidentKey(kind: 'EMAIL_ROW', outboxId: string, code: string): IncidentKey;
export function incidentKey(kind: 'RECEIPT_AGE', deliveryGroupKey: string, level: 'P1' | 'P0'): IncidentKey;
export function incidentKey(kind: 'RECEIPT_NO_RECIPIENT', orderId: string): IncidentKey;
export function incidentKey(kind: 'RECEIPT_ROW_DEAD', orderId: string, role: string): IncidentKey;
export function incidentKey(kind: 'ORDER_MAIL_BOUNCED', orderId: string, templateKey: string): IncidentKey;
export function incidentKey(
  kind: 'refund-approval' | 'refund-sla40' | 'refund-overdue' | 'refund-stale20',
  requestId: string,
): IncidentKey;
export function incidentKey(kind: 'refund-erasure' | 'refund-erasure-d20', applicantId: string): IncidentKey;
export function incidentKey(kind: 'deadline-breach' | 'wiki-cold-stall', subject: string): IncidentKey;
export function incidentKey(kind: 'material-baseline-missing', applicationId: string): IncidentKey;
export function incidentKey(
  kind:
    | 'scenario-a-auto-stuck'
    | 'scenario-a-promo-short'
    | 'vest-stalled-14d'
    | 'vest-stalled-30d'
    | 'cfo-origin-missing',
  subject: string,
): IncidentKey;
export function incidentKey(kind: 'tg-undeliverable', subject: 'spike'): IncidentKey;
export function incidentKey(
  kind: 'counselor-escalation' | 'counselor-season-cap' | 'counselor-wiki-report',
  subject: string,
): IncidentKey;
export function incidentKey(
  kind: 'wiki-step-up-rejected' | 'feedback-escalation',
  requestId: string,
): IncidentKey;
export function incidentKey(
  kind: 'wiki-apply-error' | 'wiki-urgent-quarantine-stuck',
  requestId: string,
): IncidentKey;
export function incidentKey(kind: 'role-permission-changed', changeId: string): IncidentKey;
export function incidentKey(kind: 'doc-erased', documentId: string): IncidentKey;
export function incidentKey(kind: 'breaker', breakerId: string, state: string): IncidentKey;
export function incidentKey(kind: 'ai-overspend' | 'voice-call-breach', callKey: string): IncidentKey;
export function incidentKey(
  kind: 'ai-overspend-flood' | 'voice-call-breach-flood',
  utcDay: string,
  step: string,
): IncidentKey;
export function incidentKey(kind: 'wiki-discrepancy-lock', cb04DedupeKey: string): IncidentKey;
export function incidentKey(kind: 'cb04-paid-flag', specNodeKey: string): IncidentKey;
export function incidentKey(kind: 'stepup-assertion-fail', challengeSha256Prefix: string): IncidentKey;
/** One open ticket for all refused submissions: whoever can submit one can submit thousands. */
export function incidentKey(kind: 'stepup-submission-fail', source: 'ops-api'): IncidentKey;
export function incidentKey(kind: 'ops-lock-terminated', session: string): IncidentKey;
export function incidentKey(kind: 'ops-lock-hogged', login: 'ops_api_server'): IncidentKey;
export function incidentKey(kind: 'admin-refusal-spike', securityEventKind: string): IncidentKey;
export function incidentKey(kind: 'scanner-signatures', level: 'P1' | 'P2'): IncidentKey;
export function incidentKey(kind: 'curator-down', level: 'P0' | 'P1'): IncidentKey;
export function incidentKey(kind: 'erasures-export', state: 'stale'): IncidentKey;
export function incidentKey(kind: 'experiment-halted', experimentKey: string): IncidentKey;
export function incidentKey(kind: 'minor-paid-order', orderId: string): IncidentKey;
export function incidentKey(kind: string, subject: string, extra?: string): IncidentKey {
  const key = extra === undefined ? `${kind}:${subject}` : `${kind}:${subject}:${extra}`;
  if (key.length > 200) throw new RangeError('incident key too long');
  return key as IncidentKey;
}

/** The only closed set of categories whose ticket a later fact may close (`ops.ticket_auto_resolve` acts on `auto_resolvable` rows only). */
export const AUTO_RESOLVABLE_CATEGORIES: ReadonlySet<Incident['category']> = new Set<Incident['category']>([
  'RECEIPT_NOT_SENT',
  'RECEIPT_UNDELIVERED',
  'REFUND_APPROVAL_PENDING',
  'SYSTEM_REFUND_PENDING_SLA_BREACH',
  'REFUND_APPROVAL_OVERDUE',
  'REFUND_APPROVAL_STALE_20D',
  'REFUND_BLOCKS_ERASURE',
  'REFUND_BLOCKS_ERASURE_D20',
  'TELEGRAM_UNDELIVERABLE_SPIKE',
  'SCANNER_SIGNATURES_STALE',
  'CURATOR_DOWN',
  'ERASURES_EXPORT_STALE',
]);

export interface VestStalledSummary {
  readonly orderId: string;
  readonly targetId: string;
  readonly unresolvedHeads: number;
}

/** PII-free by type: ids, the category, ages and deadlines only (TC-21 B-7). */
export interface RefundRequestSummary {
  readonly requestId: string;
  readonly category: 'SCENARIO_A_BUYER' | 'SCENARIO_A_AUTO_14D' | 'PAYMENT_INTEGRITY' | 'OPS_MANUAL';
  readonly amountCents: number | null;
}

export type Incident =
  | {
      /** A refund waits for staff approval (founder override FO-T6-1): P0 for payment-integrity refunds, P1 otherwise. */
      readonly priority: 'P0' | 'P1';
      readonly category: 'REFUND_APPROVAL_PENDING';
      readonly dedupeKey: IncidentKey;
      readonly summary: RefundRequestSummary;
    }
  | {
      /** A system-created refund request is still unapproved after 40 hours (finance U-7): paged while the 48-hour promise can still be kept. */
      readonly priority: 'P1';
      readonly category: 'SYSTEM_REFUND_PENDING_SLA_BREACH';
      readonly dedupeKey: IncidentKey;
      readonly summary: RefundRequestSummary & { readonly ageS: number };
    }
  | {
      /** A refund request is still unapproved after 72 hours. */
      readonly priority: 'P0';
      readonly category: 'REFUND_APPROVAL_OVERDUE';
      readonly dedupeKey: IncidentKey;
      readonly summary: RefundRequestSummary & { readonly ageS: number };
    }
  | {
      /** Unapproved after 20 days: the founder is paged (approve-only: the system can escalate, never approve). */
      readonly priority: 'P0';
      readonly category: 'REFUND_APPROVAL_STALE_20D';
      readonly dedupeKey: IncidentKey;
      readonly summary: RefundRequestSummary & { readonly ageS: number; readonly escalation: 'FOUNDER' };
    }
  | {
      /** An awaiting refund blocks a requested account deletion: the GDPR Art. 12(3) clock is running. */
      readonly priority: 'P0';
      readonly category: 'REFUND_BLOCKS_ERASURE';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly requestIds: readonly string[]; readonly dsrDeadlineAt: string };
    }
  | {
      readonly priority: 'P0';
      readonly category: 'REFUND_BLOCKS_ERASURE_D20';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: {
        readonly requestIds: readonly string[];
        readonly dsrDeadlineAt: string;
        readonly escalation: 'FOUNDER';
      };
    }
  | {
      /** A receipt row of a delivered group is dead: a recipient never got the VÕS § 55 receipt (roles only, no address). */
      readonly priority: 'P1';
      readonly category: 'RECEIPT_RECIPIENT_UNDELIVERED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly orderId: string; readonly roles: readonly string[] };
    }
  | {
      /** An order-bound mail the portal cannot replace hard-bounced (T4 parity). */
      readonly priority: 'P1';
      readonly category: 'ORDER_MAIL_BOUNCED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly orderId: string; readonly templateKey: string };
    }
  | {
      /** A WF-07 notice could not be enqueued after its retry budget: the message is LOST until Ops re-drives it. */
      readonly priority: 'P1';
      readonly category: 'NOTICE_SEND_EXHAUSTED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly kind: string; readonly dedupeKey: string };
    }
  | {
      readonly priority: 'P1';
      readonly category: 'REQUIREMENT_CODE_UNCLASSIFIED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly requirementCode: RequirementCode; readonly registryVersion: number };
    }
  | {
      readonly priority: 'P1';
      readonly category: 'DOCUMENT_REDRIVE_EXHAUSTED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly documentId: string; readonly runs: number };
    }
  | {
      /** Every row of a critical delivery group hard-bounced: the portal fallback is the only channel left (TC-19 F-19). */
      readonly priority: 'P1';
      readonly category: 'EMAIL_HARD_BOUNCE';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly groupKey: string; readonly recipients: number };
    }
  | {
      /**
       * One e-mail row failed for a reason only engineering can fix (TC-26 section 1): the receipt's source changed after the promise
       * (`RENDER_SOURCE_CHANGED`) or the provider holds other bytes under its idempotency key (`IDEMPOTENCY_CONFLICT`).
       */
      readonly priority: 'P1';
      readonly category: 'EMAIL_ROW_FAILED';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly code: 'RENDER_SOURCE_CHANGED' | 'IDEMPOTENCY_CONFLICT';
        readonly outboxId: string;
        readonly templateKey: string;
        readonly orderId: string | null;
      };
    }
  | {
      /** A VÕS § 55 receipt group is older than 60 s and no mail of it has reached the provider (T4 M-l, TC-26 F-1). */
      readonly priority: 'P1';
      readonly category: 'RECEIPT_NOT_SENT';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly groupKey: string; readonly orderId: string; readonly ageS: number };
    }
  | {
      /** A VÕS § 55 receipt group is still undelivered 15 minutes after it was enqueued: the legal proof is missing (T4 M-l). */
      readonly priority: 'P0';
      readonly category: 'RECEIPT_UNDELIVERED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly groupKey: string; readonly orderId: string; readonly ageS: number };
    }
  | {
      /** A paid order has no address to send its VÕS § 55 receipt to; the obligation settled without a mail. */
      readonly priority: 'P1';
      readonly category: 'RECEIPT_NO_RECIPIENT';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly orderId: string };
    }
  | {
      /** The official deadline of an application that is still unsubmitted has passed (WF-21 `APP_DEADLINE`). */
      readonly priority: 'P0';
      readonly category: 'DEADLINE_BREACH';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly applicationId: string; readonly missingMandatory: number };
    }
  | {
      /** WF-02 has waited on a cold Wiki for more than 30 minutes: the applicant is stuck without a checklist. */
      readonly priority: 'P1';
      readonly category: 'WIKI_COLD_STALL';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly applicationId: string; readonly status: string };
    }
  | {
      /** A paid item that predates the material-change baseline got a deep-verified Wiki node: a human decides (no automatic trigger). */
      readonly priority: 'P2';
      readonly category: 'MATERIAL_CHANGE_BASELINE_MISSING';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: {
        readonly applicationId: string;
        readonly reason: 'BASELINE_MISSING' | 'FACTS_MISSING';
      };
    }
  | {
      /** The 14-day Scenario A timer could not choose for the buyer (a refusal other than "already chosen"): the item would wait forever. */
      readonly priority: 'P1';
      readonly category: 'SCENARIO_A_AUTO_RESOLVE_STUCK';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string | null;
      readonly summary: {
        readonly orderItemId: string;
        readonly outcome: 'NOT_FOUND' | 'REFUND_NOT_ALLOWED' | 'ACCOUNT_DELETING' | 'LINEAGE_UNREADABLE';
      };
    }
  | {
      /** A ZERO_CASH item's promo credit could not be restored in full: the item stays CREDITED_INELIGIBLE for a human. */
      readonly priority: 'P1';
      readonly category: 'SCENARIO_A_PROMO_RESTORATION_SHORT';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: {
        readonly orderItemId: string;
        readonly promoBackedCents: number;
        readonly restoredCents: number;
      };
    }
  | {
      /** Referral rewards of a lineage whose heads are still unresolved after 14 days (ops looks); nothing vests or claws back on elapsed time. */
      readonly priority: 'P1';
      readonly category: 'REWARD_VEST_STALLED_OPS_14D';
      readonly dedupeKey: IncidentKey;
      readonly summary: VestStalledSummary;
    }
  | {
      /** The same lineage after 30 days: the vest keeps waiting on the resolution event only (a weekly backstop poll). */
      readonly priority: 'P1';
      readonly category: 'REWARD_VEST_STALLED_30D';
      readonly dedupeKey: IncidentKey;
      readonly summary: VestStalledSummary;
    }
  | {
      /** CFO guard 1 could not run for a refunded item: it carries no `origin_order_id` (a legacy item), so the lineage was never evaluated. */
      readonly priority: 'P1';
      readonly category: 'CFO_GUARD_ORIGIN_MISSING';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly itemId: string };
    }
  | {
      /** Telegram permanently refused (400) at least `threshold` replies within 10 minutes: the bot or its payload is broken. */
      readonly priority: 'P1';
      readonly category: 'TELEGRAM_UNDELIVERABLE_SPIKE';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly count10m: number; readonly threshold: number };
    }
  | {
      /** A student asked for a person, asked the same thing a third time, or the counselor flagged that it cannot answer: a human takes the thread. */
      readonly priority: 'P1';
      readonly category: 'COUNSELOR_ESCALATION';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly reason: 'HUMAN_HELP' | 'RE_ASK' | 'MODEL_FLAG' };
    }
  | {
      /** A Looking Glass operator escalated one feedback event (M7): the student-side team takes it. Ids and the closed subject only, never the comment. */
      readonly priority: 'P1';
      readonly category: 'FEEDBACK_ESCALATION';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly eventId: string; readonly subjectType: string };
    }
  | {
      /** The counselor reports that Slice Cards contradict each other (public node ids only): the Wiki owners look. */
      readonly priority: 'P1';
      readonly category: 'COUNSELOR_WIKI_REPORT';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly nodeIds: readonly string[] };
    }
  | {
      /** A paid student used the season's $1.00 of counselor spend: the static fallback is served until a human decides. */
      readonly priority: 'P2';
      readonly category: 'COUNSELOR_SEASON_CAP_REACHED';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly limitUsd: number };
    }
  | {
      /**
       * The wiki-curator refused a backoffice request because the proof does not hold (a payload, a row or a challenge changed after the founder signed,
       * or a signature that does not verify): a compromised ops-api or a database writer is the one explanation. `detail` is the closed outcome code.
       */
      readonly priority: 'P1';
      readonly category: 'WIKI_STEP_UP_REJECTED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly requestId: string; readonly detail: string };
    }
  | {
      /** The wiki-curator gave up applying a backoffice request after repeated failures and closed it unapplied (`REJECTED_INVALID` / `APPLY_ERROR`): a human must redo or drop it. */
      readonly priority: 'P1';
      readonly category: 'WIKI_REQUEST_APPLY_ERROR';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly requestId: string; readonly kind: string };
    }
  | {
      /** An urgent quarantine (CB-04 refund signal) is still unapplied: the node keeps feeding Counselor answers until a human acts. The curator keeps retrying. */
      readonly priority: 'P0';
      readonly category: 'WIKI_URGENT_QUARANTINE_STUCK';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly requestId: string; readonly source: string };
    }
  | {
      /** A founder changed which roles may run a capability (architect RBAC-CONFIGURABLE section 6): every change is paged. */
      readonly priority: 'P1';
      readonly category: 'ROLE_PERMISSION_CHANGED';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly capability: string;
        readonly added: readonly string[];
        readonly removed: readonly string[];
        readonly changeId: number;
      };
    }
  | {
      /** A WF-15 breaker (CB-01 .. CB-06) went above its previous state: the spec's page for that breaker. */
      readonly priority: 'P0' | 'P1';
      readonly category: 'BREAKER_TRIPPED';
      readonly dedupeKey: IncidentKey;
      readonly summary: BreakerTrippedSummary;
    }
  | {
      /** An Art. 9 withdrawal erased a document that an application already SUBMITTED (or locked as a pack) had used: the item is open again and a human must tell the student. Ids only. */
      readonly priority: 'P2';
      readonly category: 'SUBMITTED_DOCUMENT_ERASED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly documentId: string; readonly applicationIds: readonly string[] };
    }
  | {
      /** WF-15 (T8 P8a): a call was booked above the cap of its budget row. One page per call key, or one summary above ten calls (M-7). Ids and amounts only. */
      readonly priority: 'P1';
      readonly category: 'AI_BUDGET_OVERSPEND';
      readonly dedupeKey: IncidentKey;
      readonly summary: AiSpendSummary | AiSpendFloodSummary;
    }
  | {
      /** WF-15 (T8 P8a): a voice call was booked above the per-call ceiling of GR-CB-008. One page per call key, or one summary above ten calls (M-7). */
      readonly priority: 'P1';
      readonly category: 'VOICE_CALL_BUDGET_BREACH';
      readonly dedupeKey: IncidentKey;
      readonly summary: AiSpendSummary | AiSpendFloodSummary;
    }
  | {
      /** CB-04 RED filed an urgent quarantine request for a Wiki spec node: public node ids only. */
      readonly priority: 'P0';
      readonly category: 'WIKI_DISCREPANCY_LOCK';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly layer: string;
        readonly nodeKey: string;
        readonly season: string;
        readonly requestId: string;
      };
    }
  | {
      /** Three distinct paid households called the same spec wrong inside 14 days (CB-04 paid-flag branch): a dual-pass re-audit is due. Never a lock of its own. */
      readonly priority: 'P1';
      readonly category: 'WIKI_PAID_FLAG_REAUDIT';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly layer: string;
        readonly nodeKey: string;
        readonly season: string;
        readonly households14d: number;
      };
    }
  | {
      /**
       * A login that is not the ops-api's checked an admin assertion and its signature does not hold (R-STEPUP-1): a stored one (the auditor) or one submitted for a step-up (the verifier, which
       * refused it: nothing happened). A compromised ops-api login or a database writer.
       */
      readonly priority: 'P0';
      readonly category: 'STEP_UP_ASSERTION_INVALID';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly challengeSha256: string;
        readonly purpose: string;
        readonly actionType: string | null;
        readonly reason: string;
      };
    }
  | {
      /** The core ended a session of the ops-api: one transaction holding any lock for 20 s, or an advisory lock found at every look for 20 s (the ops lock watchdog). Whoever needed the lock waited meanwhile. */
      readonly priority: 'P1';
      readonly category: 'OPS_LOCK_HOLDER_TERMINATED';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly pid: number;
        readonly rule: 'TRANSACTION' | 'ADVISORY';
        readonly samples: number;
        readonly transactions: number;
      };
    }
  | {
      /**
       * The ops-api login held a lock in at least half the samples of five minutes: ending sessions is not enough, someone keeps opening them or takes one short lock after the other. Runbook:
       * `ALTER ROLE ops_api_server NOLOGIN`, then end its sessions.
       */
      readonly priority: 'P0';
      readonly category: 'OPS_LOCK_HOGGED';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly heldSamples: number; readonly windowSamples: number };
    }
  | {
      /** The malware scanner's signature database is older than 3 days (P2) or 7 days (P1): the updater cannot reach its mirror, or stopped (T8 P6-4). Documents are still scanned, with the old database. */
      readonly priority: 'P1' | 'P2';
      readonly category: 'SCANNER_SIGNATURES_STALE';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly databaseVersion: number; readonly ageDays: number };
    }
  | {
      /**
       * Wiki work is not progressing: the oldest answerable verification request waits for 15 minutes (buyers wait for their checklist), or the oldest back-office request for 5. The wiki-curator is stopped,
       * cut off or stuck, or its verification runs fail. `late` names the queue. P0 when any urgent quarantine has waited for 5 minutes.
       */
      readonly priority: 'P0' | 'P1';
      readonly category: 'CURATOR_DOWN';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly late: readonly ('verification' | 'inbox')[];
        readonly verificationPending: number;
        readonly verificationOldestAgeS: number;
        readonly inboxPending: number;
        readonly inboxOldestAgeS: number;
      };
    }
  | {
      /** The daily export of the erasure ledger is older than 36 hours, or none can be found (T8 P17.3): a restore made now could not tell who was erased since. `newest` is an instant, no identifier. */
      readonly priority: 'P1';
      readonly category: 'ERASURES_EXPORT_STALE';
      readonly dedupeKey: IncidentKey;
      readonly summary: { readonly newest: string | null; readonly ageHours: number | null };
    }
  | {
      /** WF-15 stopped a RUNNING experiment without a human (T8 P13): a broken split, abandonment above the control, or a RED economics breaker. Counts and thresholds only. */
      readonly priority: 'P1';
      readonly category: 'EXPERIMENT_HALTED';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly experimentKey: string;
        readonly reason: 'SRM' | 'ABANDONMENT' | 'BREAKER';
        readonly stats: Readonly<Record<string, number | string | readonly string[]>>;
      };
    }
  | {
      /** An ops correction made the buyer of a PAID order a minor, and the order was bought without a guardian (ENG-T8 M-10): the order is kept, a human decides. */
      readonly priority: 'P1';
      readonly category: 'MINOR_CORRECTION_PAID_ORDER';
      readonly dedupeKey: IncidentKey;
      readonly applicantId: string;
      readonly summary: { readonly orderId: string };
    }
  | {
      /** More than the threshold of one kind of admin-plane refusal inside ten minutes (a login guesser, a raw-export probe, a break-glass probe). */
      readonly priority: 'P2';
      readonly category: 'ADMIN_REFUSAL_SPIKE';
      readonly dedupeKey: IncidentKey;
      readonly summary: {
        readonly eventKind: string;
        readonly count: number;
        readonly windowMinutes: number;
      };
    };

/**
 * The open-ticket facts of a tripped breaker. PII-free by type: the breaker id, its state, public issuer BIN prefixes (CB-02) and market codes (CB-05).
 */
/** PII-free by type: the call key (an id), what the ledger booked and the limit it broke, in USD. */
export interface AiSpendSummary {
  readonly callKey: string;
  readonly bookedUsd: number;
  readonly limitUsd: number;
}

/** More than ten calls of one signal in the window (M-7): the count, the total above the limits and the ten worst call keys. */
export interface AiSpendFloodSummary {
  readonly calls: number;
  readonly excessUsd: number;
  readonly worstCallKeys: readonly string[];
}

export interface BreakerTrippedSummary {
  readonly breakerId: string;
  readonly state: 'YELLOW' | 'RED';
  readonly failingBins: readonly string[];
  readonly markets: readonly string[];
}

/** Every category the incident port can raise: the key set of the admin inbox's family map. */
export type IncidentCategory = Incident['category'];

export interface IncidentSinkPort {
  /** Own transaction (a standalone statement). */
  raise(incident: Incident): Promise<void>;
  /**
   * The caller's transaction (TC-25 R-2): the ticket commits or rolls back with the state change that caused it, so a rolled-back request
   * leaves no ticket. Never catches: a failing ticket write fails the caller's transaction.
   */
  raiseIn(tx: TxScope, incident: Incident): Promise<void>;
  /**
   * Closes the OPEN ticket of `dedupeKey` in the caller's transaction (`ops.ticket_auto_resolve`: only `auto_resolvable` rows, a closed set of
   * categories). Returns how many tickets closed; a key with no open ticket is 0, never an error. `reason` is an UPPER_SNAKE code, no free text.
   */
  resolveIn(tx: TxScope, dedupeKey: IncidentKey, reason: string): Promise<number>;
  /** The same close in its own statement (sweeps and workers only). */
  resolve(dedupeKey: IncidentKey, reason: string): Promise<number>;
}

/**
 * Own transaction, ONCE EVER per `dedupeKey` (`ops.raise_ticket_once`): a key that already has a ticket of any status, resolved or not, raises nothing. For a page about a fact that cannot go away
 * inside its window (a call's booked cost only grows), where re-paging a resolved ticket every five minutes would be a flood. A separate port: only WF-15's spend signals need it.
 */
export interface IncidentOncePort {
  raiseOnce(incident: Incident): Promise<void>;
}
