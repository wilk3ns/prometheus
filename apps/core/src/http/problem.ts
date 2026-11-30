import {
  ApiError,
  ERROR_STATUS,
  type ErrorCode,
  type FieldError,
  type ProblemDetails,
} from '@prometheus/contracts';
import type { z } from 'zod';
import type { AppContext } from './context.js';

/** RFC 9457 `application/problem+json` rendering (ENG-T3 §3.1). Never includes stack traces or request data. */
const TITLES: Readonly<Record<ErrorCode, string>> = {
  VALIDATION_FAILED: 'Request validation failed',
  PAYLOAD_TOO_LARGE: 'Request body too large',
  UNAUTHENTICATED: 'Authentication required',
  OIDC_TOKEN_INVALID: 'Identity token rejected',
  TURNSTILE_FAILED: 'Bot protection check failed',
  RATE_LIMITED: 'Too many requests',
  PROFILE_COMPLETION_REQUIRED: 'Profile completion required',
  EU_RESIDENCY_NOT_SUPPORTED: 'EU citizens and residents are not supported',
  MINOR_NOTICE_ACK_REQUIRED: 'Minor notice acknowledgement required',
  CONSENT_INVALID: 'Consent does not match the shown text',
  AI_DISCLOSURE_REQUIRED: 'AI disclosure acknowledgement required',
  STATE_CONFLICT: 'State conflict',
  NOT_FOUND: 'Not found',
  IDEMPOTENCY_KEY_REUSED: 'Idempotency key reused with a different request',
  VOICE_QUOTA_EXHAUSTED: 'Voice quota exhausted',
  VOICE_CONCURRENCY: 'Voice capacity reached',
  VOICE_SLOT_HELD: 'A voice session is already active',
  VOICE_UNAVAILABLE: 'Voice is unavailable',
  WEBHOOK_SIGNATURE_INVALID: 'Webhook signature invalid',
  DEPENDENCY_DEGRADED: 'A dependency is unavailable',
  INTERNAL: 'Internal error',
};

export function problemBody(error: ApiError, traceId: string): ProblemDetails {
  return {
    type: `urn:prometheus:problem:${error.code.toLowerCase().replace(/_/g, '-')}`,
    title: TITLES[error.code],
    status: error.status,
    code: error.code,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    ...(error.extras.fieldErrors === undefined ? {} : { field_errors: [...error.extras.fieldErrors] }),
    ...(error.extras.noticeCopyKey === undefined ? {} : { notice_copy_key: error.extras.noticeCopyKey }),
    trace_id: traceId,
  };
}

export function problemResponse(c: AppContext, error: ApiError): Response {
  const headers: Record<string, string> = { 'content-type': 'application/problem+json' };
  if (error.extras.retryAfterSeconds !== undefined)
    headers['retry-after'] = String(error.extras.retryAfterSeconds);
  return new Response(JSON.stringify(problemBody(error, c.get('traceId'))), {
    status: error.status,
    headers,
  });
}

export function zodFieldErrors(error: z.ZodError): FieldError[] {
  return error.issues
    .slice(0, 20)
    .map((i) => ({ path: i.path.map(String).join('.') || '<root>', message: i.message }));
}

export function validationError(error: z.ZodError, detail = 'request body is invalid'): ApiError {
  return new ApiError('VALIDATION_FAILED', detail, { fieldErrors: zodFieldErrors(error) });
}

export const INTERNAL_STATUS = ERROR_STATUS.INTERNAL;
