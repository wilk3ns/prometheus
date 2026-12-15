import { z } from 'zod';
import { RouteText } from './route-text.js';

/**
 * The feedback engine's wire contracts (T6 M-B2, ENG-T6 5.2 `fb`). No body names an applicant: the principal is the applicant, and a prompt
 * token (signed by the server for ONE applicant and ONE subject) is the only way to say "this answer".
 */
export const FeedbackSubjectType = z.enum([
  'COUNSELOR_REPLY',
  'DOC_VERDICT',
  'ESSAY_REVIEW',
  'BLUEPRINT',
  'MATCH_RESULT',
  'VOICE_INTAKE',
  'CHECKOUT',
  'PARENT_PAY',
]);
export type FeedbackSubjectType = z.infer<typeof FeedbackSubjectType>;

export const FeedbackSentiment = z.enum(['UP', 'DOWN', 'NEUTRAL']);
export type FeedbackSentiment = z.infer<typeof FeedbackSentiment>;

export const FeedbackReasonCode = z.string().regex(/^[A-Z_]{2,40}$/);
const ReasonCodes = z.array(FeedbackReasonCode).max(4);

const SurfaceCode = z.string().regex(/^[a-z][a-z0-9_.]{2,63}$/);
const TargetId = z.uuid();
/** The raw comment a student may type; it is scrubbed and cut to 350 characters before it reaches the database. */
const RawComment = z.string().max(2_000);

/** The signed prompt the server hands out (`_feedback_prompt`): present it back to submit or to dismiss. */
export const FeedbackPromptView = z.strictObject({
  token: z.string().min(40).max(1_024),
  subject_type: FeedbackSubjectType,
  target_id: TargetId,
  surface_code: SurfaceCode,
  expires_at: z.iso.datetime(),
});
export type FeedbackPromptView = z.infer<typeof FeedbackPromptView>;

export const FeedbackSuppressionReason = z.enum([
  'SESSION_LIMIT',
  'WINDOW_LIMIT',
  'SURFACE_COOLDOWN',
  'DISMISSED',
  'DEADLINE_PANIC',
  'PRE_PAID',
  'SCENARIO_A_OR_REFUND',
  'DAY0_REJECTED',
  'AFTER_SERVER_ERROR',
]);
export type FeedbackSuppressionReason = z.infer<typeof FeedbackSuppressionReason>;

export const FeedbackEligibilityRequest = z.strictObject({
  subject_type: FeedbackSubjectType,
  target_id: TargetId,
  surface_code: SurfaceCode,
  /** The surface has just shown a 5xx or a failure screen: no prompt. */
  after_error: z.boolean().optional(),
});
export type FeedbackEligibilityRequest = z.infer<typeof FeedbackEligibilityRequest>;

export const FeedbackEligibilityResponse = z.strictObject({
  eligible: z.boolean(),
  prompt: FeedbackPromptView.nullable(),
  suppressed_reason: FeedbackSuppressionReason.nullable(),
});
export type FeedbackEligibilityResponse = z.infer<typeof FeedbackEligibilityResponse>;

export const SubmitFeedbackRequest = z.strictObject({
  prompt: z.string().min(40).max(1_024),
  sentiment: FeedbackSentiment,
  reason_codes: ReasonCodes.optional(),
  comment: RawComment.optional(),
  /** The page route pattern, already normalised by the client (`/p/[REDACTED]`); the server normalises it again. */
  route: RouteText(256).optional(),
});
export type SubmitFeedbackRequest = z.infer<typeof SubmitFeedbackRequest>;

/**
 * `PATCH /api/v1/feedback/:id` (docs/11 section 4.2): the second layer of the SAME answer: reason chips and an optional note, within 15 minutes of the answer. The sentiment is not here: an answer
 * is never changed, and a second `POST /feedback` for the subject still returns the first. `reason_codes: []` clears the chips; `comment: ''` clears the note.
 */
export const EnrichFeedbackRequest = z
  .strictObject({ reason_codes: ReasonCodes.optional(), comment: RawComment.optional() })
  .refine((body) => body.reason_codes !== undefined || body.comment !== undefined, {
    message: 'send reason_codes, comment or both',
  });
export type EnrichFeedbackRequest = z.infer<typeof EnrichFeedbackRequest>;

export const DismissFeedbackRequest = z.strictObject({ prompt: z.string().min(40).max(1_024) });
export type DismissFeedbackRequest = z.infer<typeof DismissFeedbackRequest>;

export const ImplicitSignalKind = z.enum(['REGENERATE', 'COPY', 'ABANDON', 'REASK', 'ESCALATE', 'DWELL']);
export type ImplicitSignalKind = z.infer<typeof ImplicitSignalKind>;

export const ImplicitSignalRequest = z.strictObject({
  signal_kind: ImplicitSignalKind,
  subject_type: FeedbackSubjectType,
  target_id: TargetId,
  value_num: z.number().min(0).max(1_000_000).optional(),
});
export type ImplicitSignalRequest = z.infer<typeof ImplicitSignalRequest>;

/** The parent's feedback (cookie `pm_pfb`, no student session): only a sentiment, reasons and a scrubbed comment. */
export const ParentFeedbackRequest = z.strictObject({
  sentiment: FeedbackSentiment,
  reason_codes: ReasonCodes.optional(),
  comment: RawComment.optional(),
});
export type ParentFeedbackRequest = z.infer<typeof ParentFeedbackRequest>;

/** `POST /api/v1/feedback/parent/start`: the parent's own pay-link capability token (in the body, as on every `pay` route). */
export const ParentFeedbackStartRequest = z.strictObject({ token: z.string().min(16).max(256) });
export type ParentFeedbackStartRequest = z.infer<typeof ParentFeedbackStartRequest>;
