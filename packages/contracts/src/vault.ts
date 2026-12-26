import { z } from 'zod';
import { Locale } from './identity.js';

/**
 * Vault contracts (ENG-T5 M-C): document upload / status DTOs, the doc-sandbox job envelope, the VLM output and the
 * essay-review output. Request bodies are strict. Model output schemas are the ONLY thing a model may return; their parse
 * is still untrusted input to the deterministic validators of `apps/core/src/modules/vault`.
 */
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, { message: 'must be lower-case hex SHA-256' });

/** Hard ceiling of one upload (quarantine presign, sandbox stream cap, `vault.document.size_bytes` CHECK). */
export const MAX_UPLOAD_BYTES = 15_728_640;

/**
 * Wall clock of ONE sandbox job (TC-14 HIGH-3): past it the sandbox kills every process group, answers `PROCESSING_LIMIT` and exits.
 * The core client waits for the deadline PLUS this slack, never less (a client that gives up first would leave the job running and
 * the next job answered "busy"); `apps/doc-sandbox` mirrors the number (it imports nothing from the monorepo) and a test keeps them equal.
 */
export const SANDBOX_JOB_DEADLINE_MS = 120_000;
export const SANDBOX_CLIENT_SLACK_MS = 15_000;

export const DocumentMime = z.enum(['application/pdf', 'image/jpeg', 'image/png']);
export type DocumentMime = z.infer<typeof DocumentMime>;

/**
 * A Wiki requirement code, verbatim (`PASSPORT`, `TRANSCRIPT_OF_RECORDS`, `HAGUE_APOSTILLE_ON_ATTESTAT`, ...). Never a handling class: how a
 * code is handled is decided by `handlingOf` in apps/core; the sandbox is told `PASSPORT_BIO` only for a passport.
 */
export const RequirementCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);

export const ValidationStatus = z.enum([
  'PENDING',
  'VALIDATING',
  'VALIDATED',
  'REJECTED',
  'NEEDS_HUMAN_GLANCE',
]);
export type ValidationStatus = z.infer<typeof ValidationStatus>;

/** The COPY-U1 key of the explicit GDPR Art. 9(2)(a) consent a health document is uploaded under (verbatim text in `@prometheus/copy`). */
export const ART9_CONSENT_COPY_KEY = 'vault.consent.art9_health_upload';

/**
 * The consent the student ticked, bound to the exact text shown: the key, the SHA-256 of that text in `locale` (the server recomputes it from `@prometheus/copy` and refuses a mismatch with 422
 * `CONSENT_INVALID`) and the locale. Required on `POST /documents/upload-url` for a slot whose `handling` is `HEALTH` (422 `ART9_CONSENT_REQUIRED` without it); ignored for any other slot.
 */
export const Art9Consent = z.strictObject({
  copy_key: z.literal(ART9_CONSENT_COPY_KEY),
  copy_sha256: Sha256Hex,
  locale: Locale,
});
export type Art9Consent = z.infer<typeof Art9Consent>;

export const UploadUrlRequest = z.strictObject({
  slot_group_id: z.uuid(),
  size_bytes: z.int().min(1).max(MAX_UPLOAD_BYTES),
  mime: DocumentMime,
  art9_consent: Art9Consent.optional(),
});
export type UploadUrlRequest = z.infer<typeof UploadUrlRequest>;

export const UploadUrlResponse = z.strictObject({
  document_id: z.uuid(),
  upload_url: z.string(),
  method: z.literal('PUT'),
  headers: z.record(z.string(), z.string()),
  expires_at: z.iso.datetime(),
});
export type UploadUrlResponse = z.infer<typeof UploadUrlResponse>;

/** The client's own hash of the bytes it uploaded; the sandbox recomputes it from the quarantined object. */
export const ConfirmRequest = z.strictObject({ sha256: Sha256Hex });
export type ConfirmRequest = z.infer<typeof ConfirmRequest>;

/**
 * `POST /api/v1/me/consents/art9-health/withdraw` (T8 P8a, A1 H-4): the student withdraws the GDPR Art. 9 consent. With a `document_id`: of that ONE upload (a document that is not the caller's, or has no
 * health consent, is a 404). Without: of EVERY upload of the caller that carries an Art. 9 consent, in one transaction (all or nothing); a student with none gets 200 `{withdrawn_at: null, withdrawn_count: 0}`.
 * The documents are rejected and erased, their derived data and every archive that may hold them go too. Idempotent: a repeat answers the same instant and count.
 */
export const Art9WithdrawRequest = z.strictObject({ document_id: z.uuid().optional() });
export type Art9WithdrawRequest = z.infer<typeof Art9WithdrawRequest>;
export const Art9WithdrawResponse = z.strictObject({
  /** The instant of the (latest) withdrawal record of the documents addressed; `null` when the student has no health document. */
  withdrawn_at: z.iso.datetime().nullable(),
  /** How many documents the request addressed (all of them are withdrawn afterwards; a repeat answers the same number). */
  withdrawn_count: z.number().int().nonnegative(),
});
export type Art9WithdrawResponse = z.infer<typeof Art9WithdrawResponse>;

/** Why a document was refused or parked (stable codes; the UI text is a client-side COPY-U1 concern). */
export const DocumentReasonCode = z.enum([
  /** The student withdrew the Art. 9 consent of this upload: the file and everything derived from it are erased. */
  'CONSENT_WITHDRAWN',
  // sandbox
  'MAGIC_BYTES_MISMATCH',
  'INFECTED',
  'SIGNED_PDF_ACTIVE_CONTENT',
  'INPUT_SHA256_MISMATCH',
  'INPUT_TOO_LARGE',
  'TOO_MANY_PAGES',
  'PIXEL_LIMIT',
  'PDF_UNPARSABLE',
  'SANDBOX_OUTPUT_COLLISION',
  /** The sandbox hit its job deadline (a document that cannot be processed in time is refused, not retried forever). */
  'PROCESSING_LIMIT',
  /** The pipeline failed terminally (the sandbox crashed on this very document twice, or the retry budget was exhausted). */
  'PROCESSING_FAILED',
  // deterministic validators
  'UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID',
  'MRZ_DOB_MISMATCH',
  'PASSPORT_VALIDITY_TOO_SHORT',
  'WRONG_DOCUMENT_TYPE',
  /** The model read a document class that the requirement code does not allow (interim map; a human glance decides). */
  'CLASS_MISMATCH',
  'CONSTRAINT_VIOLATION',
  'FORMAT_NOT_ACCEPTED',
  // human glance
  'PREVIEW_WITHHELD_FRAMING',
  /** An identity-, health- or biometric-like slot: no preview was made and no model read it; a human decides. */
  'PREVIEW_WITHHELD_SENSITIVE',
  'MRZ_CHECK_DIGIT_FAILED',
  'MRZ_UNREADABLE',
  'NAME_MISMATCH',
  'LOW_CONFIDENCE',
  'TAMPER_FLAGGED',
  'VLM_UNAVAILABLE',
  'VLM_OUTPUT_INVALID',
  'VLM_SLOT_CAP_REACHED',
  'VLM_APPLICANT_CAP_REACHED',
  'APPLICANT_PROFILE_INCOMPLETE',
]);
export type DocumentReasonCode = z.infer<typeof DocumentReasonCode>;

export const DocumentView = z.strictObject({
  id: z.uuid(),
  slot_group_id: z.uuid(),
  document_type: z.string(),
  validation_status: ValidationStatus,
  reason_codes: z.array(z.string()),
  size_bytes: z.int(),
  mime: DocumentMime,
  pades_present: z.boolean(),
  /** `<= 5 min` download URL of the sanitised document; present only for a VALIDATED / NEEDS_HUMAN_GLANCE document. */
  download_url: z.string().nullable(),
  download_expires_at: z.iso.datetime().nullable(),
  sha256: Sha256Hex.nullable(),
  out_sha256: Sha256Hex.nullable(),
});
export type DocumentView = z.infer<typeof DocumentView>;

// ---- doc-sandbox job envelope (ENG-T5 5.1, TECH_CONSULT-9 L5) ------------------------------------------------

const HttpUrl = z.url({ protocol: /^https?$/ }).max(4096);

export const SandboxRejectCode = z.enum([
  'MAGIC_BYTES_MISMATCH',
  'INFECTED',
  'SIGNED_PDF_ACTIVE_CONTENT',
  'INPUT_SHA256_MISMATCH',
  'INPUT_TOO_LARGE',
  'TOO_MANY_PAGES',
  'PIXEL_LIMIT',
  'PDF_UNPARSABLE',
  'PROCESSING_LIMIT',
]);
export type SandboxRejectCode = z.infer<typeof SandboxRejectCode>;

/**
 * The headers a store requires on an upload link, as the sandbox may send them (ADR-S-T8-17 decisions 2 and 4): a closed list of names, each with its closed list of values. They are covered by the signature of
 * the job, so nobody but the core can add, change or remove one. A new name is an amendment of that ADR.
 */
export const SandboxPutHeaders = z.strictObject({
  'content-type': DocumentMime.optional(),
  'x-ms-blob-type': z.literal('BlockBlob').optional(),
});
export type SandboxPutHeaders = z.infer<typeof SandboxPutHeaders>;

export const SandboxJobRequest = z
  .strictObject({
    job_id: z.uuid(),
    /** Presigned GET of the quarantined object (sandbox endpoint). Never logged. */
    input_url: HttpUrl,
    declared_sha256: Sha256Hex,
    declared_mime: DocumentMime,
    declared_type: RequirementCode,
    /** Presigned PUT targets in `clean-vault` (sandbox endpoint), each with its headers. The preview pair is absent when no preview is wanted. */
    clean_put_url: HttpUrl,
    clean_put_headers: SandboxPutHeaders,
    preview_put_url: HttpUrl.optional(),
    preview_put_headers: SandboxPutHeaders.optional(),
    /** Extract bounded text (essay / CV types). */
    want_text: z.boolean(),
    max_pages: z.int().min(1).max(50),
  })
  .refine((job) => (job.preview_put_url === undefined) === (job.preview_put_headers === undefined), {
    path: ['preview_put_headers'],
    message: 'present exactly when preview_put_url is',
  });
export type SandboxJobRequest = z.infer<typeof SandboxJobRequest>;

/** How the page-1 preview of a PASSPORT_BIO was framed (TECH_CONSULT-9 M8). */
export const PreviewFraming = z.enum(['NOT_APPLICABLE', 'TD3_MRZ_BAND', 'ID1', 'OTHER']);
export type PreviewFraming = z.infer<typeof PreviewFraming>;

/**
 * The sandbox's deterministic pre-screen of a preview it was asked to build for a GENERAL document (TC-18 2): `CLEAR` the preview was
 * built; `ID1_GEOMETRY` / `MRZ_TEXT_LAYER` it was WITHHELD (the page looks like an ID-1 card, or its text layer carries a machine
 * readable zone); `NOT_APPLICABLE` no preview was requested, or the type has its own mask (the passport).
 */
export const PreviewScreen = z.enum(['NOT_APPLICABLE', 'CLEAR', 'ID1_GEOMETRY', 'MRZ_TEXT_LAYER']);
export type PreviewScreen = z.infer<typeof PreviewScreen>;

export const SandboxJobResponse = z.discriminatedUnion('outcome', [
  z.strictObject({
    job_id: z.uuid(),
    outcome: z.literal('OK'),
    input_sha256: Sha256Hex,
    out_sha256: Sha256Hex,
    out_size_bytes: z.int().min(1),
    out_mime: DocumentMime,
    /** The preview was produced and uploaded (JPEG); `null` when withheld (ID-1, off-aspect passport page). */
    preview_sha256: Sha256Hex.nullable(),
    preview_framing: PreviewFraming,
    preview_screen: PreviewScreen,
    /** B-B, or B-LT passing the TC-23 gates (`ByteRange 0..EOF`, a CMS digest that matches, a clean AST). NOT proof of authenticity (no trust anchor). */
    pades_present: z.boolean(),
    pages: z.int().min(1),
    preview_pages: z.int().min(0),
    extracted_text: z.string().max(65_536).nullable(),
    recycled: z.boolean(),
  }),
  z.strictObject({
    job_id: z.uuid(),
    outcome: z.literal('REJECTED'),
    reject_code: SandboxRejectCode,
    input_sha256: Sha256Hex.nullable(),
    recycled: z.boolean(),
  }),
]);
export type SandboxJobResponse = z.infer<typeof SandboxJobResponse>;

// ---- RTE-doc.vlm (blind: the prompt never carries a name or a date of birth) -----------------------------------

export const DocClass = z.enum([
  'PASSPORT_BIO',
  'NATIONAL_ID',
  'TRANSCRIPT',
  'DIPLOMA',
  'CERTIFICATE',
  'LETTER',
  'PHOTO',
  'OTHER',
]);
export type DocClass = z.infer<typeof DocClass>;

export const DocVlmResult = z.strictObject({
  doc_class: DocClass,
  confidence: z.number().min(0).max(1),
  /** Free text from the model; only an allowlisted code ever reaches a decision. */
  tamper_flags: z
    .array(z.enum(['EDITED_REGION', 'MISMATCHED_FONT', 'PHOTO_OF_SCREEN', 'ILLEGIBLE', 'OTHER']))
    .max(5),
  /** The machine readable zone exactly as printed, 2 lines (TD3) or 3 lines (TD1); `null` when there is none or it cannot be read. */
  mrz_lines: z.array(z.string().max(44)).min(2).max(3).nullable(),
  printed_name_latin: z.string().max(120).nullable(),
  expiry_date: z.iso.date().nullable(),
  /**
   * ISO 639-1 language of instruction a degree or diploma page STATES (architect M-A3b C1 ruling 2); `null` or absent when none is printed.
   * Untrusted model output: only the conjunctive PoliMi translation waiver ever reads it, never alone.
   */
  instruction_language: z
    .string()
    .regex(/^[a-z]{2}$/)
    .nullable()
    .optional(),
});
export type DocVlmResult = z.infer<typeof DocVlmResult>;

// ---- RTE-essay.review ----------------------------------------------------------------------------------------

export const EssayComment = z.strictObject({
  /** Exact characters of the draft, `draft.slice(start, end) === quote`. */
  start: z.int().min(0),
  end: z.int().min(1),
  quote: z.string().min(1).max(400),
  category: z.enum(['CLARITY', 'STRUCTURE', 'SPECIFICITY', 'TONE', 'GRAMMAR', 'RELEVANCE']),
  /** A question or an observation about the passage; never a rewritten passage. */
  comment: z.string().min(1).max(400),
});
export type EssayComment = z.infer<typeof EssayComment>;

export const EssayReviewResult = z.strictObject({
  comments: z.array(EssayComment).max(12),
  overall: z.array(z.string().min(1).max(300)).max(5),
});
export type EssayReviewResult = z.infer<typeof EssayReviewResult>;

export const EssayReviewView = z.strictObject({
  id: z.uuid(),
  document_id: z.uuid(),
  application_id: z.uuid().nullable(),
  comments: z.array(EssayComment),
  overall: z.array(z.string()),
  created_at: z.iso.datetime(),
});
export type EssayReviewView = z.infer<typeof EssayReviewView>;
