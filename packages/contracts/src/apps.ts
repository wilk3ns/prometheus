import { z } from 'zod';

/** Stage 6 guided self-submission contracts (ENG-T5 5.4). Request bodies are strict. */

export const DecisionOutcome = z.enum(['ACCEPTED', 'REJECTED', 'WAITLISTED', 'WITHDRAWN']);
export type DecisionOutcome = z.infer<typeof DecisionOutcome>;

export const MarkSubmittedRequest = z.strictObject({
  external_application_ref: z.string().min(1).max(128).optional(),
  receipt_document_id: z.uuid().optional(),
});
export type MarkSubmittedRequest = z.infer<typeof MarkSubmittedRequest>;

export const RemindersRequest = z.strictObject({ portal_reminders_enabled: z.boolean() });
export type RemindersRequest = z.infer<typeof RemindersRequest>;

export const DecisionRequest = z.strictObject({ decision_outcome: DecisionOutcome });
export type DecisionRequest = z.infer<typeof DecisionRequest>;

export const EssayReviewRequest = z.strictObject({ application_id: z.uuid() });
export type EssayReviewRequest = z.infer<typeof EssayReviewRequest>;
