import type { DurableKey } from '../../../durable/durable-types.js';
import type { Locale, ProgramMatch, SlotKey, VoiceAgentProfile } from '@prometheus/contracts';
import type { AcademicProfileValues, SlotMap } from '../domain/slots.js';
import type { CallKind, ConsentToLog, QuotaState } from '../domain/voice-rules.js';

/** Ports of the intake module (implemented in ../infra over the app_core connection / ModelRouter / DBOS). */

export interface ApplicantGate {
  readonly applicantId: string;
  readonly profileCompleted: boolean;
  readonly minorAckRequiredButMissing: boolean;
  readonly dob: string | null;
  readonly citizenshipCountry: string | null;
  readonly residenceCountry: string | null;
  readonly identityAnchorHmac: string;
  readonly emailCanonicalHmac: string;
  readonly fullNameLatin: string | null;
  readonly preferredLanguage: Locale;
  readonly utmClass: string | undefined;
}

export interface SessionConsent extends ConsentToLog {
  readonly copySha256: string;
  readonly locale: Locale;
}

export interface NewSessionRecord {
  readonly id: string;
  readonly applicantId: string;
  readonly modality: 'TEXT_CHAT' | 'WEBRTC_VOICE';
  readonly language: Locale;
  readonly disclosureSha256: string;
  readonly storeAudio: boolean;
  readonly profile: VoiceAgentProfile;
  readonly consents: readonly SessionConsent[];
}

export type SlotAcquisition =
  | {
      readonly kind: 'ACQUIRED';
      readonly slotExpiresAt: Date;
      readonly maxDurationSeconds: number;
      readonly storedProfile: VoiceAgentProfile;
      readonly callKind: CallKind;
    }
  | { readonly kind: 'PROFILE_INCOMPLETE' }
  | { readonly kind: 'QUOTA_EXHAUSTED' }
  | { readonly kind: 'CONCURRENCY' }
  | { readonly kind: 'SLOT_HELD' }
  | { readonly kind: 'RETRIES_EXHAUSTED' };

export interface SessionRow {
  readonly id: string;
  readonly applicantId: string;
  readonly modality: 'WEBRTC_VOICE' | 'TEXT_CHAT' | 'HYBRID';
  readonly language: Locale;
  readonly status: 'ACTIVE' | 'COMPLETED' | 'ABANDONED';
  readonly profile: VoiceAgentProfile;
  readonly storeAudio: boolean;
  readonly providerConversationId: string | null;
  readonly durationSeconds: number | null;
  readonly slotActive: boolean;
}

export type BindOutcome = 'BOUND' | 'ALREADY_BOUND' | 'MISMATCH' | 'INACTIVE';

export interface StoredSlot {
  readonly key: SlotKey;
  readonly value: unknown;
  readonly source: 'STT' | 'CHAT' | 'USER_EDITED';
}

export interface CompletionResult {
  readonly profileVersion: number;
  readonly matchCount: number;
}

/**
 * Output of WF-11 step 1. HIGH-4: durable step outputs are checkpointed in `dbos_core`, so they carry only the
 * opaque slot id and booleans, never an applicant id or other personal data.
 */
export interface PostCallApplied {
  /** False when this call was already reconciled (idempotent re-execution). */
  readonly applied: boolean;
  readonly profile: VoiceAgentProfile;
  /** Platform USD for the duration that was charged (VERIFIED: actual; EXPIRED: >= the reservation). */
  readonly chargedSeconds: number;
}

export type ReconcileMode = 'VERIFIED' | 'EXPIRED';

/** An expired, not yet reconciled voice slot (sweeper input; opaque ids only). */
export interface ExpiredSlot {
  readonly slotId: string;
  readonly profile: VoiceAgentProfile;
  readonly acquiredAt: Date;
  readonly expiresAt: Date;
  readonly conversationId: string | null;
  /** Seconds reserved at acquisition (the full-call charge basis). */
  readonly reservedSeconds: number;
}

/** Outcome of opening the budget of an unattributable conversation (idempotent per conversation id). */
export interface UnattributedOpened {
  /** False on a replay: the conversation was already opened (and any extra call already charged). */
  readonly firstSeen: boolean;
  readonly extraCallCharged: boolean;
}

export type ChatSessionOutcome = 'CREATED' | 'DAILY_SESSION_CAP';

/** Same-UTC-day chat usage inherited from non-expired 180-day tombstones (ENG-T4 §0.3 Item 1; MAX over signals). */
export interface ChatInheritance {
  readonly sessions: number;
  readonly spendUsd: number;
}

export interface VoiceLedgerRow {
  readonly idempotencyKey: string;
  readonly callKey: string;
  readonly provider: string;
  readonly family: 'replay' | 'elevenlabs';
  readonly modelOrSku: string;
  readonly costUsd: number;
  readonly latencyMs: number;
  /** B1 / ENG-T4 5(b): RESERVATION when a reservation is booked because no measurement can ever arrive. */
  readonly costBasis: 'MEASURED' | 'RESERVATION';
}

/** Why a chat reply was withheld: the kind of the first finding of the shared claim validator (TC-19 F-13). */
export type ReplyWithheldReason = 'URL' | 'MONEY' | 'DATE' | 'GUARANTEE' | 'CREDENTIAL';

export type ReplyScreening =
  { readonly ok: true } | { readonly ok: false; readonly reason: ReplyWithheldReason };

/**
 * The intake chat's door to the shared claim validator (T3's `reply-filter.ts` is gone). The intake assistant has no facts to state, so
 * the implementation runs the validator in INTAKE mode: any amount, date, guarantee or link that is not on the official allowlist withholds
 * the reply, and nothing is repaired.
 */
export interface ReplyGuardPort {
  screen(reply: string): Promise<ReplyScreening>;
}

export interface IntakeStore {
  readGate(applicantId: string): Promise<ApplicantGate | undefined>;
  readQuota(applicantId: string): Promise<QuotaState | undefined>;
  /**
   * C1: at most `dailyCap` chat sessions per UTC day (SERIALIZABLE count + insert), counting the sessions inherited
   * from a deleted account's tombstone (D1 / Item 1).
   */
  createChatSession(
    record: NewSessionRecord,
    dailyCap: number,
    inheritedSessions: number,
  ): Promise<ChatSessionOutcome>;
  /** Item 1: same-day chat sessions / spend inherited from tombstones matching the applicant's anchor or email. */
  chatInheritance(applicantId: string): Promise<ChatInheritance>;
  /**
   * U-2 (Item 1): writes today's chat sessions + spend (own + inherited) into the ANCHOR + EMAIL tombstones through
   * the SECURITY DEFINER `intake.record_chat_tombstone_spend`, then moves the anchor-keyed day budget to 0.
   */
  recordChatTombstone(applicantId: string, dailyBudgetKey: string): Promise<boolean>;
  /** TTL hygiene: deletes expired tombstones (SECURITY DEFINER). */
  purgeExpiredTombstones(): Promise<number>;
  /** C1: server-side turn index (1-based) under the 40-turn cap; `undefined` once the cap is reached. */
  nextChatTurn(sessionId: string, maxTurns: number): Promise<number | undefined>;
  /** Hosts of `wiki.official_domain_allowlist` (read via wiki_reader) for the reply guard's allowlist (M7). */
  allowlistedHosts(): Promise<ReadonlyArray<{ readonly host: string; readonly allowSubdomains: boolean }>>;
  /** Hosts of the deactivated rows (`active = false`) of the same table: never cached by the caller (Option B, zero stale window). */
  deactivatedHosts(): Promise<readonly string[]>;
  /**
   * ENG-T3 §4.2 `acquireVoiceSlot`, SERIALIZABLE with bounded retries on 40001/40P01: gate re-assertion, lazy
   * expiry, quota lock + decision, global concurrency count, session + slot insert (slot id = session id).
   * V1: the call is RESERVED in the same transaction (calls_used + 1, worst-case seconds on the quota, worst-case
   * USD on `econ.call_budget` `voice:<slot id>`).
   */
  acquireVoiceSlot(
    record: NewSessionRecord,
    limits: { readonly maxConcurrent: number; readonly slotTtlSeconds: number },
  ): Promise<SlotAcquisition>;
  /** Compensation for a failed vendor mint: refunds the reservation, releases the slot (`MINT_FAILED`), abandons. */
  releaseAfterMintFailure(sessionId: string): Promise<void>;
  findSession(applicantId: string, sessionId: string): Promise<SessionRow | undefined>;
  findSessionById(sessionId: string): Promise<SessionRow | undefined>;
  /** LOW-2: the session a conversation is already bound to (no vendor round trip). */
  findSessionByConversation(conversationId: string): Promise<SessionRow | undefined>;
  /**
   * T3 cycle-2 HIGH: opens `econ.call_budget` `voice:unattributed:<conversation>` for a verified conversation that
   * cannot be attributed to its own slot and, on a slot MISMATCH, charges that slot's applicant one extra FULL call
   * in the same transaction. Idempotent: the budget row gates the charge.
   */
  openUnattributedCall(
    conversationId: string,
    chargeExtraCallToSlot: string | undefined,
  ): Promise<UnattributedOpened>;
  /** Binds the vendor conversation id (vendor-reported correlation) to a non-abandoned voice session. */
  bindConversation(sessionId: string, conversationId: string): Promise<BindOutcome>;
  /** GR-AI-031: never overwrites a USER_EDITED value unless the new source is USER_EDITED too. */
  upsertSlots(
    applicantId: string,
    sessionId: string,
    slots: ReadonlyArray<{ readonly key: SlotKey; readonly value: unknown }>,
    source: 'STT' | 'CHAT' | 'USER_EDITED',
  ): Promise<void>;
  listSlots(applicantId: string): Promise<StoredSlot[]>;
  /**
   * One transaction: academic_profile upsert (profile_version + 1), session COMPLETED, eligibility matches,
   * applicant -> PROFILE_READY (unless ACTIVE_APPLICANT).
   */
  completeIntake(args: {
    readonly applicantId: string;
    readonly sessionId: string;
    readonly profile: AcademicProfileValues;
    readonly completenessPct: number;
    readonly matches: readonly ProgramMatch[];
  }): Promise<CompletionResult>;
  /**
   * WF-11 step 1 (one transaction, idempotent on `voice_slot.reconciled_at`): release the slot, record the raw
   * duration, reconcile the reservation (VERIFIED: actual; EXPIRED: full call) and settle the USD reservation.
   */
  applyPostCall(
    slotId: string,
    durationSeconds: number,
    endedReason: EndedReason,
    mode: ReconcileMode,
  ): Promise<PostCallApplied>;
  /** Records the NO_AUDIO verification on the session bound to `conversationId` (no-op once the account is gone). */
  recordVendorAudio(
    conversationId: string,
    facts: { readonly present: boolean; readonly deleted: boolean },
  ): Promise<void>;
  /** Releases held slots overdue by more than `graceSeconds` (the timer's backstop). */
  expireOverdueSlots(graceSeconds?: number): Promise<number>;
  /** The idempotent CAS of ONE slot's expiry (the `VOICE_SESSION_TIMEOUT` handler); `true` when this call released it. */
  expireSlot(slotId: string): Promise<boolean>;
  /** Sweeper: expired slots without a reconciliation, older than `graceSeconds` past expiry. */
  unreconciledExpiredSlots(graceSeconds: number): Promise<ExpiredSlot[]>;
  /**
   * Sweeper: no vendor conversation was found for the slot. Called only AFTER the reservation was metered (cycle-2
   * HIGH): the reserved call stays charged on the quota and the USD reservation is settled into the ledger row.
   */
  markReconciledWithoutConversation(slotId: string): Promise<void>;
  /** Sweeper: reconciled NO_AUDIO conversations whose vendor deletion was not confirmed (re-drive). */
  pendingVendorDeletions(olderThanSeconds: number): Promise<string[]>;
  /** USD per minute of `elevenlabs` / `agents-standard` from `econ.rate_card` (latest valid row). */
  voiceMinuteRate(): Promise<number>;
  /** Appends VOICE ledger rows (idempotent per key) and returns the call's total metered USD. */
  meterVoice(callKey: string, rows: readonly VoiceLedgerRow[]): Promise<number>;
  /** U-2: every vendor footprint of the applicant not confirmed deleted (bound conversations + unbound slots). */
  vendorPurgeTargets(applicantId: string): Promise<VendorPurgeTarget[]>;
}

/** LOW-1: whether voice may start (the vendor agent policy was verified); chat never depends on it. */
export interface VoiceAvailability {
  isAvailable(): boolean;
}

/** Per-applicant daily chat budget (atomic reservation on `econ.call_budget`; the cap is never exceeded). */
export interface ChatBudgetPort {
  /** `ceilingUsd` (<= capUsd) lowers the cap for this reservation (inherited tombstone spend). */
  reserve(key: string, capUsd: number, amountUsd: number, ceilingUsd: number): Promise<boolean>;
  settle(key: string, reservedUsd: number, actualUsd: number): Promise<void>;
}

export interface ChatTurnOutput {
  readonly reply: string;
  readonly patches: ReadonlyArray<{ readonly key: string; readonly value: unknown }>;
  readonly costUsd: number;
}

/** RTE-intake.chat through the ModelRouter (APPLICANT_PII, untrusted text fenced). */
export interface IntakeChatPort {
  turn(args: {
    readonly language: Locale;
    readonly currentSlots: SlotMap;
    readonly text: string;
    readonly idempotencyKey: string;
    readonly callKey: string;
  }): Promise<ChatTurnOutput | undefined>;
}

/** RTE-intake.extract_slots: post-call transcript fallback when the vendor sent no Data Collection results. */
export interface SlotExtractorPort {
  extract(args: {
    readonly transcript: string;
    readonly idempotencyKey: string;
  }): Promise<ReadonlyArray<{ readonly key: string; readonly value: unknown }> | undefined>;
}

/** A vendor footprint to purge (opaque ids only). */
export type VendorPurgeTarget =
  | { readonly kind: 'CONVERSATION'; readonly conversationId: string }
  | {
      readonly kind: 'SLOT_WINDOW';
      readonly slotId: string;
      readonly profile: VoiceAgentProfile;
      readonly acquiredAt: string;
      readonly expiresAt: string;
    };

/**
 * The vendor's call status as a closed set (TC-22 TQ5): the raw status is free text of a third party and never crosses the durable
 * boundary. `intake.voice_call.ended_reason` therefore holds EndedReason plus two reconciler-written values, `MINT_FAILED` and
 * `NO_VENDOR_CONVERSATION`. [ASSUMPTION] done / failed / processing / initiated / in-progress is the ElevenLabs status set.
 */
export const ENDED_REASONS = [
  'done',
  'failed',
  'processing',
  'initiated',
  'in-progress',
  'SWEPT_EXPIRED',
] as const;
export type EndedReason = (typeof ENDED_REASONS)[number] | 'OTHER';
export const endedReasonOf = (raw: string): EndedReason => ENDED_REASONS.find((r) => r === raw) ?? 'OTHER';

/** Durable voice workflows on DBOS `dbos_core` (inputs and outputs carry opaque ids only). */
export interface PostCallWorkflowPort {
  /** WF-11, single-flight id `voice-post-call:${conversation_id}`. */
  start(args: {
    readonly conversationId: string;
    readonly slotId: string;
    readonly durationSeconds: number;
    readonly endedReason: EndedReason;
    readonly mode: ReconcileMode;
  }): Promise<StartedPostCall>;
  /** Durable vendor deletion with long backoff (sweeper re-drive / U-2), not awaited by the caller. */
  enqueueVendorPurge(target: VendorPurgeTarget, tag: string): Promise<void>;
}

/** A started (or joined) WF-11 run; `result` settles when the run finishes (the vendor step may retry for hours). */
export interface StartedPostCall {
  readonly workflowId: string;
  readonly result: Promise<PostCallSummary>;
}

export interface PostCallSummary {
  readonly workflowId: DurableKey;
  readonly applied: boolean;
  readonly vendorAudioPresent: boolean | null;
  readonly vendorDeleted: boolean | null;
  readonly callCostUsd: number;
  readonly budgetBreached: boolean;
}
