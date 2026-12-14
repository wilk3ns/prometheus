import type { CounselorAnswer } from '@prometheus/contracts';
import type { Locale } from '@prometheus/copy';
import type { AccountFacts } from '../domain/account-facts.js';
import type { CardRef, ProgramContext } from '../domain/cards.js';
import type { QuotaDenial, QuotaPhase } from '../domain/quota.js';
import type { CardView, HistoryMessage, TurnInput } from '../domain/turn-input.js';

export type Channel = 'WEB' | 'TELEGRAM';

/** `msg.conversation_message.claim_validator_result` of what we sent. */
export type ClaimResult = 'PASSED' | 'REPAIRED' | 'FALLBACK_SAFE' | 'BLOCKED' | 'HUMAN_ESCALATED';

export interface StoredReply {
  readonly text: string;
  readonly result: ClaimResult;
  readonly isAiGenerated: boolean;
  /** `msg.conversation_message.id` of the stored reply: the subject a student's feedback on this answer names. */
  readonly messageId?: string;
}

export interface ThreadState {
  /** Set when this inbound key was already answered: a retry returns it with 0 model calls. */
  readonly answered: StoredReply | null;
  readonly takeoverActive: boolean;
  readonly disclosureShown: boolean;
  /** Up to 10 earlier messages, oldest first, never the current one. */
  readonly history: readonly HistoryMessage[];
  /** The student's own earlier messages (a longer window, newest last), for the re-ask rule. */
  readonly recentStudentTexts: readonly string[];
}

/** The usage row an admitted turn reserved against: settled with the measured spend afterwards. */
export interface AdmissionTicket {
  readonly applicantId: string;
  readonly dayUtc: string;
  readonly phase: QuotaPhase;
  readonly seasonCode: string | null;
}

/**
 * The web turn's claim on its own idempotency key. It is taken in the SAME transaction (and under the same per-applicant lock) as the quota
 * reservation, so two concurrent requests with one `Idempotency-Key` can never both reach the model.
 */
export interface InboundClaim {
  readonly inboundKey: string;
  readonly scrubbedText: string;
}

export type AdmissionOutcome =
  | { readonly kind: 'ADMITTED'; readonly ticket: AdmissionTicket }
  | { readonly kind: 'DENIED'; readonly reason: QuotaDenial }
  /** The key was answered between the first read and the claim: return that reply, 0 calls. */
  | { readonly kind: 'REPLAY'; readonly reply: StoredReply }
  /** The key is being answered right now (claimed less than `CLAIM_WINDOW_SECONDS` ago, no reply yet): the caller retries. */
  | { readonly kind: 'IN_FLIGHT' };

/** A claim without a reply older than this is an abandoned turn (crashed process): a retry may be admitted again. Longer than the worst-case turn. */
export const CLAIM_WINDOW_SECONDS = 60;

export interface GroundedSource {
  readonly kind: string;
  readonly nodeId: string;
  readonly version: number;
}

export interface ReplyRecord {
  readonly applicantId: string;
  readonly channel: Channel;
  readonly inboundKey: string;
  readonly text: string;
  readonly result: ClaimResult;
  /** A model-written reply (an AI message); static copy is stored as a SYSTEM message. */
  readonly modelServed: {
    readonly provider: string;
    readonly model: string;
    readonly promptVersion: string;
  } | null;
  readonly grounded: readonly GroundedSource[];
}

/** Persistence of the conversation and the per-applicant quota (one adapter: `KyselyCounselorStore`). */
export interface CounselorStore {
  readState(applicantId: string, inboundKey: string): Promise<ThreadState>;
  /** The web inbound message (a Telegram one is stored by the msg module's `recordInboundTurn`). Idempotent on the key. */
  recordInbound(args: {
    readonly applicantId: string;
    readonly inboundKey: string;
    readonly scrubbedText: string;
  }): Promise<void>;
  /**
   * TC-19 F-14: one transaction under an advisory lock; on admit the full turn budget is reserved. With a `claim` (web) the inbound message is
   * stored in the same transaction as the reservation: a key that is already claimed returns `REPLAY` or `IN_FLIGHT` before any quota is read.
   */
  admit(applicantId: string, claim?: InboundClaim): Promise<AdmissionOutcome>;
  /** `reserved -= 3000; spent += measuredMicros`. */
  settle(ticket: AdmissionTicket, measuredMicros: number): Promise<void>;
  /** Stores the reply under `out:<inboundKey>`; idempotent (a second call returns the first). */
  recordReply(record: ReplyRecord): Promise<StoredReply>;
  markDisclosureShown(applicantId: string): Promise<void>;
}

/** The applicant's own messages, newest first (`id` is a UUID v7: the cursor is the last id of a page). */
export interface CounselorHistoryReader {
  readHistory(applicantId: string, limit: number, before: string | undefined): Promise<readonly HistoryRow[]>;
  /** Whether a human takeover of the applicant's thread is active now (the student's poll after a reload). */
  takeoverActive(applicantId: string): Promise<boolean>;
}

export interface HistoryRow {
  readonly id: string;
  readonly direction: string;
  readonly channel: string;
  readonly text: string;
  readonly isAiGenerated: boolean;
  readonly claimValidatorResult: string;
  readonly grounded: unknown;
  readonly createdAt: Date;
}

/** The read-only tools over the student's own account. The applicant id binds from the authenticated principal, never from a model or a body. */
export interface CounselorFactsPort {
  accountFacts(applicantId: string): Promise<AccountFacts>;
  /** The student's preferred language (the locale of the static copy of a web turn). */
  language(applicantId: string): Promise<Locale>;
  /** The programmes the cards are chosen from: the open applications first, then the shortlisted matches. */
  programs(applicantId: string): Promise<readonly ProgramContext[]>;
}

/** `get_wiki_slice_cards`: curator-authored cards of ACTIVE, non-quarantined nodes, read by primary key under the `wiki_reader` role. */
export interface SliceCardPort {
  read(refs: readonly CardRef[]): Promise<readonly CardView[]>;
}

export type ModelOutcome =
  | {
      readonly ok: true;
      readonly answer: CounselorAnswer;
      readonly served: { readonly provider: string; readonly model: string; readonly promptVersion: string };
      readonly costUsd: number;
    }
  | { readonly ok: false; readonly costUsd: number };

/** The counselor's door to the ModelRouter: the hedged answer and one repair, both against ONE `$0.003` call budget. */
export interface CounselorModelPort {
  answer(turn: { readonly callKey: string; readonly input: TurnInput }): Promise<ModelOutcome>;
  /** On the primary model; `codes` are the closed finding codes of the refused answer. */
  repair(turn: {
    readonly callKey: string;
    readonly input: TurnInput;
    readonly codes: readonly string[];
  }): Promise<ModelOutcome>;
  /** The input size of a call in tokens (the ceiling the input is trimmed to). */
  sizeOf(input: TurnInput): number;
}

/** The global daily COUNSELOR spend gate (TC-19 F-12.6). */
export interface CounselorGlobalGate {
  /** `false` when the daily breaker is RED, or the day's fast-path spend reached the Red line. */
  isOpen(): Promise<boolean>;
  /** Adds one turn's measured spend to the day's fast-path counter (non-authoritative; WF-15 sums the ledger). */
  recordSpend(micros: number): Promise<void>;
}

export interface AllowHostsSource {
  allowHosts(): Promise<ReadonlySet<string>>;
  /** The deactivated hosts, read with NO cache (Option B: zero stale window after an admin switches a host off). */
  denyHosts(): Promise<ReadonlySet<string>>;
}

export interface TurnRequest {
  readonly applicantId: string;
  readonly channel: Channel;
  /** `web:in:<applicant id>:<key>` (scoped to the applicant: another account's key can never collide) or `tg:in:<update id>`: one turn per key. */
  readonly inboundKey: string;
  readonly locale: Locale;
  /** Already PII-scrubbed. */
  readonly scrubbedText: string;
  /** The web request carried `Sec-GPC: 1`: the browser says the visitor does not consent to analytics (never set for Telegram). */
  readonly globalPrivacyControl?: boolean;
}

/**
 * What the counselor tells the telemetry engine: a SERVER_AUTHORITATIVE event, enums only (a result code, a channel, a reason) and never a text or
 * an id. Fire and forget: an analytics failure never changes an answer.
 */
export interface CounselorEventsPort {
  emit(
    applicantId: string,
    name: 'counselor_turn' | 'counselor_short_circuit' | 'counselor_throttled',
    props: Readonly<Record<string, string>>,
    signals: { readonly globalPrivacyControl: boolean },
  ): void;
}

/**
 * The feedback engine's offer for a web answer (`_feedback_prompt`). `null` = no prompt (fatigue, a sacred path, or an answer that is not a model's:
 * a handover, a static fallback, a block).
 */
export interface CounselorFeedbackPort {
  promptFor(args: {
    readonly applicantId: string;
    readonly sessionId: string;
    readonly messageId: string | null;
    readonly result: ClaimResult;
  }): Promise<FeedbackPrompt | null>;
}

/** The signed prompt as the feedback engine hands it out (structurally the contracts' `FeedbackPromptView`). */
export interface FeedbackPrompt {
  readonly token: string;
  readonly subject_type: string;
  readonly target_id: string;
  readonly surface_code: string;
  readonly expires_at: string;
}

export type TurnResult =
  | {
      readonly kind: 'REPLY';
      readonly text: string;
      readonly result: ClaimResult;
      readonly isAiGenerated: boolean;
      /** The stored reply's message id (the feedback subject), when it is stored. */
      readonly messageId: string | null;
      /** The AI disclosure text on the first reply of a web thread (EU AI Act Art. 50(1)); `null` when already shown. */
      readonly disclosure: string | null;
    }
  /** A human owns the thread: the message is stored, 0 model calls, no reply. */
  | { readonly kind: 'TAKEOVER' }
  /** The same web `Idempotency-Key` is being answered by another request right now (HTTP 409 `IDEMPOTENCY_IN_PROGRESS`, `Retry-After`). */
  | { readonly kind: 'IN_FLIGHT'; readonly retryAfterSeconds: number }
  /** Nothing was sent and no model was called. `BURST` is the 6/min limit (HTTP 429). */
  | {
      readonly kind: 'THROTTLED';
      readonly reason: 'BURST' | 'DAILY_TURN_CAP' | 'PREPAY_LIFETIME_CAP';
      readonly retryAfterSeconds: number;
    };
