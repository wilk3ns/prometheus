import type { TxScope } from '@prometheus/db';

/**
 * The ports of the Looking Glass (M7) and the Attention Observatory (M8) (ENG-T6 section 6; architect RBAC-MATRIX 2 and 2c). A reader is either a K5 reader (it names only the `*_k5`
 * views, so a cell with fewer than 5 contributors is suppressed IN SQL) or a FULL reader (raw rows, for SUPER_ADMIN and OPS_MANAGER); the file name says which and a fitness test
 * (`t6-read-boundaries`) holds the line. The service picks the reader from the caller's DISCLOSURE (fixed per role in `domain/disclosure.ts`), never from the request.
 *
 * Every cell carries `suppressed` and its measures as `number | null`: a K5 reader returns `null` measures for a suppressed cell, a FULL reader never suppresses.
 */
export interface FeedbackCell {
  readonly day: string;
  readonly subjectType: string;
  readonly surfaceCode: string;
  readonly suppressed: boolean;
  readonly respondents: number | null;
  readonly upCount: number | null;
  readonly downCount: number | null;
  readonly neutralCount: number | null;
}

export interface FunnelCell {
  readonly day: string;
  readonly stepKey: string;
  readonly suppressed: boolean;
  readonly distinctActors: number | null;
  readonly events: number | null;
}

export interface DualBuyerCell {
  readonly day: string;
  readonly paidByRole: string;
  readonly suppressed: boolean;
  readonly paidOrders: number | null;
  readonly grossEurCents: number | null;
}

/** The feedback aggregates (Looking Glass overview): implemented by the K5 reader and by the FULL reader. `subjects` is the role's FEEDBACK_SUBJECT_BY_ROLE scope. */
export interface FeedbackAggregatePort {
  cells(
    tx: TxScope,
    scope: { readonly subjects: 'ALL' | readonly string[]; readonly days: number },
  ): Promise<readonly FeedbackCell[]>;
}

export interface StreamEvent {
  readonly id: string;
  readonly applicantId: string;
  readonly orderId: string | null;
  readonly respondentRole: string;
  readonly subjectType: string;
  readonly targetId: string;
  readonly surfaceCode: string;
  readonly sentiment: string;
  readonly reasonCodes: readonly string[];
  /** The scrubbed comment, `[REMOVED]` after a moderation, or `null`. */
  readonly comment: string | null;
  readonly route: string | null;
  readonly promptVersion: string | null;
  readonly loopResolvedAt: string | null;
  /** The database's own text of the instant (microseconds): the page cursor, so a tie never skips a row. */
  readonly createdAt: string;
}

export interface StreamQuery {
  readonly limit: number;
  readonly sentiment: string | undefined;
  readonly subjectType: string | undefined;
  readonly unresolvedOnly: boolean;
  readonly before: { readonly createdAt: string; readonly id: string } | undefined;
}

export interface ReplayFacts {
  readonly event: StreamEvent;
  /** What the same applicant did around the same target (regenerate, copy, abandon, re-ask, escalate, dwell), oldest first. */
  readonly signals: ReadonlyArray<{
    readonly kind: string;
    readonly value: number | null;
    readonly occurredAt: string;
  }>;
}

/** The raw event stream and the replay of one event: FULL readers only (lock L8: they name an applicant and show a comment). */
export interface FeedbackStreamPort {
  stream(tx: TxScope, query: StreamQuery): Promise<readonly StreamEvent[]>;
  replay(tx: TxScope, eventId: string): Promise<ReplayFacts | undefined>;
}

/**
 * The observatory aggregates of the MVP (docs/08 Module 8 Zones 1-3): the daily funnel, from which the waterfall and the conversion killers are derived (`domain/observatory.ts`), and
 * the paid orders by who paid. Weekly cohorts and hook-to-revenue are Zone 4 (Phase 1.5): their `tel.mv_*` views exist and have no reader until then. Implemented by the K5 reader and
 * by the FULL reader; `days` is the window, a partition (a day) is always read whole.
 */
export interface ObservatoryReadPort {
  funnel(tx: TxScope, days: number): Promise<readonly FunnelCell[]>;
  dualBuyer(tx: TxScope, days: number): Promise<readonly DualBuyerCell[]>;
}

// ---- the loop work on one feedback event (owned by the fb module) ---------------------------------------------------------------------------------------
export type CommentState = 'NONE' | 'PRESENT' | 'REMOVED';

export interface FeedbackEventFacts {
  readonly applicantId: string;
  readonly subjectType: string;
  readonly loopResolved: boolean;
  readonly comment: CommentState;
}

/** The fb module's side of the loop actions, called INSIDE the admin transaction. */
export interface FeedbackEventPort {
  find(tx: TxScope, eventId: string): Promise<FeedbackEventFacts | undefined>;
  /** Compare-and-swap of `loop_resolved_at`: only the first resolver wins. */
  resolveLoop(
    tx: TxScope,
    input: { readonly eventId: string; readonly adminId: string },
  ): Promise<'RESOLVED' | 'ALREADY_RESOLVED' | 'NOT_FOUND'>;
}

/** `fb.fn_redact_comment` (the fb module's `KyselyCommentModeration`): proves the step-up in the database; `false` when there is no comment left to remove. */
export interface CommentRedactionPort {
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

/** Does an OPEN or IN_PROGRESS ticket with this dedupe key exist? A read in the caller's transaction (`ops.discrepancy_ticket`); the ops module owns the table, the admin plane only asks. */
export interface OpenTicketProbe {
  isOpenIn(tx: TxScope, dedupeKey: string): Promise<boolean>;
}

/** Everything M7 and M8 need, as one dependency of the ops app: the two readers of each surface (the service picks by disclosure) and the fb module's loop side. */
export interface IntelligencePorts {
  readonly lookingGlassK5: FeedbackAggregatePort;
  readonly lookingGlassFull: FeedbackAggregatePort & FeedbackStreamPort;
  readonly observatoryK5: ObservatoryReadPort;
  readonly observatoryFull: ObservatoryReadPort;
  readonly feedbackEvents: FeedbackEventPort;
  readonly moderation: CommentRedactionPort;
  readonly openTickets: OpenTicketProbe;
}
