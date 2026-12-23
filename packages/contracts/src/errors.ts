import { z } from 'zod';

/**
 * RFC 9457 problem details (ENG-T3 §3.1): every API error is `application/problem+json`
 * `{ type, title, status, code, detail?, field_errors?, trace_id }`. `code` is the canonical machine code.
 */
export const ErrorCode = z.enum([
  'VALIDATION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHENTICATED',
  'OIDC_TOKEN_INVALID',
  'TURNSTILE_FAILED',
  'RATE_LIMITED',
  'PROFILE_COMPLETION_REQUIRED',
  'EU_RESIDENCY_NOT_SUPPORTED',
  'MINOR_NOTICE_ACK_REQUIRED',
  'CONSENT_INVALID',
  'AI_DISCLOSURE_REQUIRED',
  'STATE_CONFLICT',
  'NOT_FOUND',
  'IDEMPOTENCY_KEY_REUSED',
  'VOICE_QUOTA_EXHAUSTED',
  'VOICE_CONCURRENCY',
  'VOICE_SLOT_HELD',
  'VOICE_UNAVAILABLE',
  'WEBHOOK_SIGNATURE_INVALID',
  'DEPENDENCY_DEGRADED',
  'INTERNAL',
  // ENG-T4 commerce
  'OUT_OF_CATALOG',
  'DEADLINE_BUFFER',
  'MIN_CART_2_APPS_115_EUR',
  'QUOTE_EXPIRED',
  'PRICE_CHANGED',
  'GUARDIAN_REQUIRED',
  'ATTESTATION_MISSING',
  'LINK_GONE',
  'SWAP_LOCKED',
  // ENG-T4 architect ruling (U-2 pre-merge): retryable, nothing was deleted
  'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
  // ENG-T4 M-A: database/lock pressure (consult item 1 error map)
  'SERVICE_UNAVAILABLE',
  // ENG-T5: Scenario A with nothing refundable (S-4), per-applicant essay review cap (M-C), sandbox concurrency (M-C)
  'REFUND_NOT_ALLOWED',
  'ESSAY_REVIEW_CAP_REACHED',
  'SANDBOX_BUSY',
  // ENG-T6 FO-T6-2: one open correction per checklist item
  'CORRECTION_ALREADY_OPEN',
  // ENG-T6 M-B1: the same counselor Idempotency-Key is already being answered (retry in a moment)
  'IDEMPOTENCY_IN_PROGRESS',
  // ENG-T6 M-C1 ops-api: the admin's role may not call this route / a fresh WebAuthn step-up bound to this exact action is missing or refused
  'FORBIDDEN',
  'STEP_UP_REQUIRED',
  // ENG-T6 M-C2a: a raw export of student data is refused for every role (security/01)
  'RAW_EXPORT_FORBIDDEN',
  // ENG-T6 M-C2b: the founder-adjustable permission table (locks L1-L9), a repeated backoffice request, a stale settlement snapshot, a refund still awaiting approval, a read that needs a break-glass grant
  'ROLE_PERMISSION_LOCKED',
  'ROLE_PERMISSION_NO_CHANGE',
  'ROLE_PERMISSION_STALE',
  'DUPLICATE_REQUEST',
  'STALE_SNAPSHOT',
  'REFUND_AWAITING_APPROVAL',
  'BREAK_GLASS_REQUIRED',
  /** ENG-T8 P8b 422: a stored HTML or SVG object is never linked for download (the break-glass document view). */
  'BLOB_MIME_FORBIDDEN',
  /** 409: a payment of this order is processing or already succeeded at the vendor; nothing can be re-signed (the pay. screen shows its processing state, never "the order changed"). */
  'PAYMENT_IN_PROGRESS',
  /** ENG-T8 A1 H-6 409 + `Retry-After`: an earlier open order of the buyer is still being closed (or its intent is being created); retry the same request shortly. */
  'ORDER_CLOSING_IN_PROGRESS',
  /** ENG-T7 M-Q 409: a programme + season of the request is already in a PAID order of the applicant (`program_ids` / `conflicts` name them). */
  'PROGRAM_ALREADY_PURCHASED',
  /** ENG-T7 M-Q 409: a programme + season of the request is held by ANOTHER open order of the applicant (not the one the request replaces). */
  'PROGRAM_IN_OPEN_ORDER',
  /** ENG-T7 M-Q 429 + Retry-After: the cap of failed payment confirmations in 24 h (ADR-S-T7-21) is reached; no new payment is started until the oldest failure ages out. */
  'PAYMENT_ATTEMPTS_EXHAUSTED',
  /** ENG-T7 M-Q 422: a health document (`handling` HEALTH) is uploaded without the explicit Art. 9 consent bound to its text (`art9_consent` of `POST /documents/upload-url`). */
  'ART9_CONSENT_REQUIRED',
  'SUBMISSION_CONFIRMATION_REQUIRED',
  /** ENG-T8 P10 422: a price campaign would sell below the contribution-margin floor (ENG-T4 Gate 3); `field_errors` carries `MARGIN_FLOOR`. */
  'MARGIN_FLOOR_BREACH',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** Why a U-2 account deletion was refused (machine-readable; the human text is a client-side COPY-U1 string). */
export const AccountDeleteBlockedReason = z.enum([
  'SETTLEMENT_IN_FLIGHT',
  'MANUAL_REFUND_PENDING',
  'OPEN_PAYMENT_DISPUTE',
]);
export type AccountDeleteBlockedReason = z.infer<typeof AccountDeleteBlockedReason>;

/** What a purchase refusal names: the programme + season, the applicant's order that holds it and whether that order is open or paid. */
export const PurchaseConflict = z.strictObject({
  program_id: z.string(),
  admission_season: z.string(),
  state: z.enum(['IN_OPEN_ORDER', 'PURCHASED']),
  order_id: z.uuid(),
});
export type PurchaseConflict = z.infer<typeof PurchaseConflict>;

export const FieldError = z.strictObject({ path: z.string(), message: z.string() });
export type FieldError = z.infer<typeof FieldError>;

export const ProblemDetails = z.strictObject({
  type: z.string(),
  title: z.string(),
  status: z.int().min(400).max(599),
  code: ErrorCode,
  detail: z.string().optional(),
  field_errors: z.array(FieldError).optional(),
  /** Extra machine-readable members (RFC 9457 §3.2 extension members), e.g. `notice_copy_key`. */
  notice_copy_key: z.string().optional(),
  /** 409 ACCOUNT_DELETE_PAYMENT_IN_FLIGHT: the typed refusal reason (the contract; `detail` is only a hint). */
  blocked_reason: AccountDeleteBlockedReason.optional(),
  /** ENG-T4 409 PRICE_CHANGED: the re-validated totals the payer must re-confirm, and their hash. */
  new_totals: z.record(z.string(), z.unknown()).optional(),
  new_priced_sha256: z.string().optional(),
  /** ENG-T7 M-Q 409 PROGRAM_ALREADY_PURCHASED / PROGRAM_IN_OPEN_ORDER: the offending programme ids (deduplicated) and, per programme + season, the holding order. */
  program_ids: z.array(z.string()).optional(),
  conflicts: z.array(PurchaseConflict).optional(),
  trace_id: z.string(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;

export const ERROR_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  PAYLOAD_TOO_LARGE: 413,
  UNAUTHENTICATED: 401,
  OIDC_TOKEN_INVALID: 401,
  TURNSTILE_FAILED: 403,
  RATE_LIMITED: 429,
  PROFILE_COMPLETION_REQUIRED: 403,
  EU_RESIDENCY_NOT_SUPPORTED: 403,
  MINOR_NOTICE_ACK_REQUIRED: 422,
  CONSENT_INVALID: 422,
  AI_DISCLOSURE_REQUIRED: 422,
  STATE_CONFLICT: 409,
  NOT_FOUND: 404,
  IDEMPOTENCY_KEY_REUSED: 409,
  VOICE_QUOTA_EXHAUSTED: 429,
  VOICE_CONCURRENCY: 429,
  VOICE_SLOT_HELD: 429,
  VOICE_UNAVAILABLE: 503,
  WEBHOOK_SIGNATURE_INVALID: 401,
  DEPENDENCY_DEGRADED: 503,
  INTERNAL: 500,
  OUT_OF_CATALOG: 422,
  DEADLINE_BUFFER: 422,
  MIN_CART_2_APPS_115_EUR: 422,
  QUOTE_EXPIRED: 409,
  PRICE_CHANGED: 409,
  GUARDIAN_REQUIRED: 422,
  ATTESTATION_MISSING: 422,
  LINK_GONE: 410,
  SWAP_LOCKED: 409,
  ACCOUNT_DELETE_PAYMENT_IN_FLIGHT: 409,
  SERVICE_UNAVAILABLE: 503,
  REFUND_NOT_ALLOWED: 422,
  ESSAY_REVIEW_CAP_REACHED: 429,
  SANDBOX_BUSY: 503,
  CORRECTION_ALREADY_OPEN: 409,
  IDEMPOTENCY_IN_PROGRESS: 409,
  FORBIDDEN: 403,
  STEP_UP_REQUIRED: 403,
  RAW_EXPORT_FORBIDDEN: 403,
  ROLE_PERMISSION_LOCKED: 422,
  ROLE_PERMISSION_NO_CHANGE: 422,
  ROLE_PERMISSION_STALE: 409,
  DUPLICATE_REQUEST: 409,
  STALE_SNAPSHOT: 409,
  REFUND_AWAITING_APPROVAL: 409,
  BREAK_GLASS_REQUIRED: 403,
  BLOB_MIME_FORBIDDEN: 422,
  PAYMENT_IN_PROGRESS: 409,
  ORDER_CLOSING_IN_PROGRESS: 409,
  PROGRAM_ALREADY_PURCHASED: 409,
  PROGRAM_IN_OPEN_ORDER: 409,
  PAYMENT_ATTEMPTS_EXHAUSTED: 429,
  ART9_CONSENT_REQUIRED: 422,
  SUBMISSION_CONFIRMATION_REQUIRED: 422,
  MARGIN_FLOOR_BREACH: 422,
};

/** Typed domain/application error carried to the HTTP boundary and rendered as problem+json. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    readonly detail?: string,
    readonly extras: {
      readonly fieldErrors?: readonly FieldError[];
      readonly noticeCopyKey?: string;
      readonly blockedReason?: AccountDeleteBlockedReason;
      readonly retryAfterSeconds?: number;
      /** 409 PRICE_CHANGED extension members. */
      readonly priceChange?: {
        readonly newTotals: Readonly<Record<string, unknown>>;
        readonly newPricedSha256: string;
      };
      /** 409 PROGRAM_ALREADY_PURCHASED / PROGRAM_IN_OPEN_ORDER: which programmes of the request the applicant already holds, and in which order. */
      readonly purchaseConflicts?: readonly {
        readonly programId: string;
        readonly admissionSeason: string;
        readonly orderId: string;
        readonly state: 'IN_OPEN_ORDER' | 'PURCHASED';
      }[];
      /** Overrides the default status (e.g. 422 VALIDATION_FAILED for an incomplete intake). */
      readonly status?: number;
    } = {},
  ) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.status = extras.status ?? ERROR_STATUS[code];
  }
}
