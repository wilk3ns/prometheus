import type { TxScope } from '@prometheus/db';
import type { FeedbackSentiment, FeedbackSubjectType, ImplicitSignalKind } from '@prometheus/contracts';
import type { FatigueState } from '../domain/fatigue.js';
import type { SacredFacts } from '../domain/sacred-path.js';

export interface NewFeedbackEvent {
  readonly id: string;
  readonly applicantId: string;
  readonly orderId: string | null;
  readonly respondentRole: 'APPLICANT' | 'PARENT';
  readonly subjectType: FeedbackSubjectType;
  readonly targetId: string;
  readonly surfaceCode: string;
  readonly sentiment: FeedbackSentiment;
  readonly reasonCodes: readonly string[];
  readonly commentRedacted: string | null;
  readonly route: string | null;
}

export interface StoredFeedback {
  readonly id: string;
  readonly subjectType: FeedbackSubjectType;
  readonly targetId: string;
  readonly surfaceCode: string;
  readonly sentiment: FeedbackSentiment;
  readonly reasonCodes: readonly string[];
  readonly commentRedacted: string | null;
  readonly createdAt: Date;
}

/** What the fatigue transaction decided: the state to store (or `undefined`: nothing changes) and the answer for the caller. */
export interface FatigueDecision<T> {
  readonly next: FatigueState | undefined;
  readonly result: T;
}

/** Persistence of `fb.*` (app_core grants: INSERT/SELECT on events and signals, SELECT/INSERT/UPDATE on fatigue, INSERT/DELETE/consume on parent tokens). */
export interface FeedbackStore {
  /** Loads the applicant's fatigue row under a row lock (created blank when absent), lets `decide` judge it and stores what it returns, in ONE transaction. */
  withFatigue<T>(applicantId: string, decide: (state: FatigueState) => FatigueDecision<T>): Promise<T>;
  /** Inserts the event; when the same subject was already answered the FIRST answer stands and its id is returned (`created: false`). */
  insertEvent(event: NewFeedbackEvent): Promise<{ readonly id: string; readonly created: boolean }>;
  /** The applicant's own event, or `undefined` (the same for "not yours" and "not there"). */
  findEvent(applicantId: string, id: string): Promise<StoredFeedback | undefined>;
  insertImplicit(signal: {
    readonly id: string;
    readonly applicantId: string;
    readonly kind: ImplicitSignalKind;
    readonly subjectType: FeedbackSubjectType;
    readonly targetId: string;
    readonly valueNum: number | null;
  }): Promise<void>;
  /**
   * Stores a token unless the order was issued `maxPerOrder` tokens (spent or not) within the last `windowSeconds`. Concurrent calls for one order are
   * serialised, so the cap is exact. A refusal says when the oldest token of the window ages out.
   */
  insertParentToken(row: {
    readonly sha256: string;
    readonly applicantId: string;
    readonly orderId: string;
    readonly ttlSeconds: number;
    readonly maxPerOrder: number;
    readonly windowSeconds: number;
  }): Promise<ParentTokenInsert>;
  /** Deletes the tokens that expired more than a day ago, spent or not (they carry only hashes, but a table must not grow without bound). Returns how many. */
  purgeParentTokens(): Promise<number>;
  /** Marks the token used (once) and returns who and which order it is for; `undefined` when unknown, used or expired. */
  consumeParentToken(
    sha256: string,
  ): Promise<{ readonly applicantId: string; readonly orderId: string } | undefined>;
}

/** The facts of the sacred paths, read from the applicant's own records. */
export interface SacredFactsPort {
  read(applicantId: string, now: Date): Promise<Omit<SacredFacts, 'afterServerError'>>;
}

/** Whether the applicant owns the subject a prompt or a signal names. */
export interface SubjectOwnershipPort {
  owns(applicantId: string, subjectType: FeedbackSubjectType, targetId: string): Promise<boolean>;
}

export type ParentTokenInsert =
  { readonly stored: true } | { readonly stored: false; readonly retryAfterSeconds: number };

/** The parent's pay link, opened with their capability token: which order it belongs to and whether it was paid. */
export interface ParentOrderPort {
  resolve(
    token: string,
  ): Promise<{ readonly orderId: string; readonly applicantId: string; readonly paid: boolean } | undefined>;
}

/** One prompt per session: `true` only for the first claim of a session id. */
export interface SessionPromptGate {
  claim(sessionId: string): Promise<boolean>;
  /** Gives a claim back (nothing was offered): the session may be asked later. */
  release(sessionId: string): Promise<void>;
}

/** Moderation of a stored comment (TQ6, ENG-T6 M7 Looking Glass): the ops-api's step-up action `FEEDBACK_COMMENT_REDACT`. */
export interface CommentModerationPort {
  /**
   * Replaces the comment of one feedback event with the constant `[REMOVED]` INSIDE the admin's transaction, through `fb.fn_redact_comment`
   * (SECURITY DEFINER; it asserts the step-up challenge was consumed in this very transaction). `false` when there is no such comment (nothing to
   * remove, or already removed).
   */
  redactComment(
    tx: TxScope,
    input: {
      readonly eventId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<boolean>;
}
