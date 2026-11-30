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
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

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
      readonly retryAfterSeconds?: number;
      /** Overrides the default status (e.g. 422 VALIDATION_FAILED for an incomplete intake). */
      readonly status?: number;
    } = {},
  ) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.status = extras.status ?? ERROR_STATUS[code];
  }
}
