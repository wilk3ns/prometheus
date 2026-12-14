import { z } from 'zod';
import { DocumentMime, ValidationStatus } from './vault.js';
import { Locale } from './identity.js';
import { AdmissionSeason } from './wiki.js';

/** Stage 6 guided self-submission contracts (ENG-T5 5.4). Request bodies are strict. */

export const DecisionOutcome = z.enum(['ACCEPTED', 'REJECTED', 'WAITLISTED', 'WITHDRAWN']);
export type DecisionOutcome = z.infer<typeof DecisionOutcome>;

/** The COPY-U1 key of the checkbox a student ticks to say they submitted on the official portal themselves (verbatim text in `@prometheus/copy`). */
export const SUBMIT_CONFIRMATION_COPY_KEY = 'stage6.pack.confirm_submitted_checkbox';

/** The checkbox as ticked, bound to the exact text shown: key, SHA-256 of that text in `locale` (recomputed by the server), locale. */
export const SubmitConfirmation = z.strictObject({
  copy_key: z.literal(SUBMIT_CONFIRMATION_COPY_KEY),
  copy_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  locale: Locale,
});
export type SubmitConfirmation = z.infer<typeof SubmitConfirmation>;

export const MarkSubmittedRequest = z.strictObject({
  /** Required: 422 `SUBMISSION_CONFIRMATION_REQUIRED` without it, 422 `CONSENT_INVALID` when the hash is not the text of that key in that locale. */
  confirmation: SubmitConfirmation.optional(),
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

/** FO-T6-2: why the applicant asks to upload a corrected document after submission (closed set; no free text, so no PII). */
export const CorrectionFlagCode = z.enum([
  'ILLEGIBLE',
  'EXPIRED',
  'WRONG_DOCUMENT',
  'TRANSLATION_REQUIRED',
  'CERTIFICATION_REQUIRED',
  'OTHER',
]);
export type CorrectionFlagCode = z.infer<typeof CorrectionFlagCode>;

export const OpenCorrectionRequest = z.strictObject({ flag_code: CorrectionFlagCode });
export type OpenCorrectionRequest = z.infer<typeof OpenCorrectionRequest>;

/** How a checklist line is handled by the vault (decided by the server's requirement registry; the client never mirrors the classification). `HEALTH`: GDPR Art. 9 data, uploaded under explicit consent; `IN_PERSON`: presented on arrival, no upload; `NORMAL`: everything else. */
export const LINE_HANDLING_CLASSES = ['NORMAL', 'HEALTH', 'IN_PERSON'] as const;
export const LineHandlingClass = z.enum(LINE_HANDLING_CLASSES);
export type LineHandlingClass = z.infer<typeof LineHandlingClass>;

export const CHECKLIST_PHASES = ['SUBMISSION', 'POST_ADMISSION', 'ON_ARRIVAL'] as const;
export const ChecklistPhase = z.enum(CHECKLIST_PHASES);
export type ChecklistPhase = z.infer<typeof ChecklistPhase>;

/** The NEWEST document uploaded to the line's slot, whatever its state (a rejected, pending or needs-a-human document is still there after a reload). `reason_codes` explain a refusal or a park. */
export const LatestDocument = z.strictObject({
  id: z.uuid(),
  validation_status: ValidationStatus,
  reason_codes: z.array(z.string()),
  mime: DocumentMime,
  size_bytes: z.int(),
  created_at: z.iso.datetime(),
});
export type LatestDocument = z.infer<typeof LatestDocument>;

/** The document the line is LINKED to (validated), with its short-lived download link. */
export const LinkedDocument = z.strictObject({
  id: z.uuid(),
  mime: z.string(),
  size_bytes: z.int(),
  sha256: z.string().nullable(),
  pades_present: z.boolean(),
  download_url: z.string().nullable(),
  download_expires_at: z.iso.datetime().nullable(),
});
export type LinkedDocument = z.infer<typeof LinkedDocument>;

export const ChecklistLineRead = z.strictObject({
  id: z.uuid(),
  /** The applicant-level slot group a document of this line is uploaded to (`POST /documents/upload-url`). */
  slot_group_id: z.uuid(),
  requirement_code: z.string(),
  is_mandatory: z.boolean(),
  status: z.enum(['MISSING', 'NEEDS_REVISION', 'VALIDATED', 'WAIVED']),
  phase: ChecklistPhase,
  handling: LineHandlingClass,
  constraints: z.record(z.string(), z.unknown()),
  due_at: z.iso.datetime().nullable(),
  document: LinkedDocument.nullable(),
  latest_document: LatestDocument.nullable(),
});
export type ChecklistLineRead = z.infer<typeof ChecklistLineRead>;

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

/** One application of the signed-in applicant (`GET /api/v1/applications`, `GET /api/v1/applications/:id`). */
export const ApplicationRead = z.strictObject({
  id: z.uuid(),
  status: z.enum(APPLICATION_STATUSES),
  program_id: z.string(),
  program_name: z.string(),
  university_name: z.string(),
  admission_season: AdmissionSeason,
  eligibility_verdict: z.enum(['ELIGIBLE', 'ELIGIBLE_WITH_CONDITIONS', 'INELIGIBLE']).nullable(),
  eligibility_reasons: z.array(z.string()),
  blueprint: z.unknown(),
  citations: z.array(z.unknown()),
  checklist: z.array(ChecklistLineRead),
  portal_url: z.string().nullable(),
  sends_email_notifications: z.boolean(),
  swap_locked_at: z.iso.datetime().nullable(),
  portal_reminders_enabled: z.boolean(),
  submitted_at: z.iso.datetime().nullable(),
  official_deadline_at: z.iso.datetime().nullable(),
  decision_outcome: DecisionOutcome.nullable(),
});
export type ApplicationRead = z.infer<typeof ApplicationRead>;

export const ApplicationsResponse = z.strictObject({ applications: z.array(ApplicationRead) });
export type ApplicationsResponse = z.infer<typeof ApplicationsResponse>;
