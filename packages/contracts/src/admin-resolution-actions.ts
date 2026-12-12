import { z } from 'zod';
import { StaffReason } from './admin-ops-actions.js';

/**
 * The inputs of the M3 manual-resolution routes (ENG-T6 section 6 M3; architect RBAC-MATRIX 2c): the signed payload of the one step-up the manual document override
 * carries, and the bodies of the routes that have none (a staff message, the four application actions). `z.strictObject` everywhere. A note on an application
 * action is a CODE (it is shown to other staff and read by a log), never a sentence.
 */
export const DocOverridePayload = z.strictObject({
  document_id: z.uuid(),
  decision: z.enum(['APPROVE', 'REJECT']),
  reason: StaffReason,
});
export type DocOverridePayload = z.infer<typeof DocOverridePayload>;

/** One staff message to a student while the human takeover is active; `client_message_id` makes a retry the same message. */
export const APPLICANT_MESSAGE_MAX_CHARS = 2000;
export const ApplicantMessageInput = z.strictObject({
  client_message_id: z.uuid(),
  content: z.string().trim().min(1).max(APPLICANT_MESSAGE_MAX_CHARS),
});
export type ApplicantMessageInput = z.infer<typeof ApplicantMessageInput>;

/** The closed set of notes an application action carries (a code the audit row and the log may hold, never a sentence). */
export const APPLICATION_NOTE_CODES = [
  'STUDENT_REQUEST',
  'STUDENT_CONFIRMED_ON_PORTAL',
  'INELIGIBLE_CONFIRMED',
  'DISPUTE_WON_CONFIRMED',
  'OTHER_SEE_TICKET',
] as const;
export type ApplicationNoteCode = (typeof APPLICATION_NOTE_CODES)[number];
const NoteCode = z.enum(APPLICATION_NOTE_CODES);

/** Why a mandatory item is waived by a human (`apps.checklist_item.waiver_reason`: `^[A-Z_]{3,64}$`, so a code). */
export const WAIVER_REASON_CODES = [
  'NOT_REQUIRED_FOR_PROGRAM',
  'PROVIDED_OFFLINE',
  'ISSUED_ON_ARRIVAL',
  'SCHOOL_WAIVED',
  'OTHER_SEE_TICKET',
] as const;
export type WaiverReasonCode = (typeof WAIVER_REASON_CODES)[number];

/**
 * `OPS_REVIEW_REQ` is left by one decision today: the application is closed as ineligible (the money is a separate, step-up refund). A RETRY of the resolution has no path
 * in the ops-api (the WF-21 sweep reads `created_at`, so an old application bumped back to `PAID_RESOLVING_REQ` is judged dead at once, and the ops-api holds no DBOS
 * client): it is an architect decision (UPSTREAM), not a value this enum may invent.
 */
export const OPS_REVIEW_DECISIONS = ['CLOSE_INELIGIBLE'] as const;
export const ResolveOpsReviewInput = z.strictObject({
  decision: z.enum(OPS_REVIEW_DECISIONS),
  note_code: NoteCode,
});
export const UnlockDisputeSwapInput = z.strictObject({ note_code: NoteCode });
export const MarkSubmittedInput = z.strictObject({
  external_application_ref: z.string().min(1).max(128).optional(),
  note_code: NoteCode,
});
export const ChecklistWaiveInput = z.strictObject({ waiver_code: z.enum(WAIVER_REASON_CODES) });
