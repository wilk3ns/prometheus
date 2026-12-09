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

export type AdmissionOutcome =
  | { readonly kind: 'ADMITTED'; readonly ticket: AdmissionTicket }
  | { readonly kind: 'DENIED'; readonly reason: QuotaDenial };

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
  /** TC-19 F-14: one transaction under an advisory lock; on admit the full turn budget is reserved. */
  admit(applicantId: string): Promise<AdmissionOutcome>;
  /** `reserved -= 3000; spent += measuredMicros`. */
  settle(ticket: AdmissionTicket, measuredMicros: number): Promise<void>;
  /** Stores the reply under `out:<inboundKey>`; idempotent (a second call returns the first). */
  recordReply(record: ReplyRecord): Promise<StoredReply>;
  markDisclosureShown(applicantId: string): Promise<void>;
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
}

export interface TurnRequest {
  readonly applicantId: string;
  readonly channel: Channel;
  /** `web:in:<key>` or `tg:in:<update id>`: one turn per key, whatever the retries. */
  readonly inboundKey: string;
  readonly locale: Locale;
  /** Already PII-scrubbed. */
  readonly scrubbedText: string;
}

export type TurnResult =
  | {
      readonly kind: 'REPLY';
      readonly text: string;
      readonly result: ClaimResult;
      readonly isAiGenerated: boolean;
      /** The AI disclosure text on the first reply of a web thread (EU AI Act Art. 50(1)); `null` when already shown. */
      readonly disclosure: string | null;
    }
  /** A human owns the thread: the message is stored, 0 model calls, no reply. */
  | { readonly kind: 'TAKEOVER' }
  /** Nothing was sent and no model was called. `BURST` is the 6/min limit (HTTP 429). */
  | {
      readonly kind: 'THROTTLED';
      readonly reason: 'BURST' | 'DAILY_TURN_CAP' | 'PREPAY_LIFETIME_CAP';
      readonly retryAfterSeconds: number;
    };
