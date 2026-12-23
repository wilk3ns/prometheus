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
  OUT_OF_CATALOG: 'Programme is not in the sellable catalog',
  DEADLINE_BUFFER: 'Application window closes too soon',
  MIN_CART_2_APPS_115_EUR: 'Minimum initial order not met',
  QUOTE_EXPIRED: 'Quote expired',
  PRICE_CHANGED: 'Price changed; re-confirm the new totals',
  GUARDIAN_REQUIRED: 'Parent or guardian details required',
  ATTESTATION_MISSING: 'Mandatory attestation missing',
  LINK_GONE: 'Payment link is no longer valid',
  SWAP_LOCKED: 'Application can no longer be swapped',
  ACCOUNT_DELETE_PAYMENT_IN_FLIGHT: 'A payment is still being processed; retry the deletion later',
  SERVICE_UNAVAILABLE: 'Service temporarily unavailable; retry shortly',
  REFUND_NOT_ALLOWED: 'Nothing is refundable for this choice',
  ESSAY_REVIEW_CAP_REACHED: 'The essay review limit has been reached',
  SANDBOX_BUSY: 'The document sandbox is busy; retry shortly',
  CORRECTION_ALREADY_OPEN: 'A correction request is already open for this document',
  IDEMPOTENCY_IN_PROGRESS: 'A request with this Idempotency-Key is still being answered',
  FORBIDDEN: 'This role may not perform this action',
  STEP_UP_REQUIRED: 'A fresh hardware-key confirmation of this exact action is required',
  RAW_EXPORT_FORBIDDEN: 'A raw export of student data is not available to any role',
  ROLE_PERMISSION_LOCKED: 'That permission change is locked',
  ROLE_PERMISSION_NO_CHANGE: 'That permission change changes nothing',
  ROLE_PERMISSION_STALE: 'The permission table changed; reload and retry',
  DUPLICATE_REQUEST: 'That request id was already used with another payload',
  STALE_SNAPSHOT: 'The record changed since it was read',
  REFUND_AWAITING_APPROVAL: 'The refund is still awaiting approval',
  BREAK_GLASS_REQUIRED: 'A break-glass grant is required',
  BLOB_MIME_FORBIDDEN: 'This file type cannot be downloaded',
  PAYMENT_IN_PROGRESS: 'A payment of this order is in progress',
  ORDER_CLOSING_IN_PROGRESS: 'A previous order is still being closed',
  PROGRAM_ALREADY_PURCHASED: 'A programme of the order is already purchased',
  PROGRAM_IN_OPEN_ORDER: 'A programme of the order is already in an open order',
  PAYMENT_ATTEMPTS_EXHAUSTED: 'Too many failed payment attempts; try again later',
  SUBMISSION_CONFIRMATION_REQUIRED:
    'Confirm that you submitted the application on the official portal yourself',
  ART9_CONSENT_REQUIRED: 'Explicit consent is required to upload a health document',
  MARGIN_FLOOR_BREACH: 'The campaign would sell below the margin floor',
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
    ...(error.extras.blockedReason === undefined ? {} : { blocked_reason: error.extras.blockedReason }),
    ...(error.extras.priceChange === undefined
      ? {}
      : {
          new_totals: { ...error.extras.priceChange.newTotals },
          new_priced_sha256: error.extras.priceChange.newPricedSha256,
        }),
    ...(error.extras.purchaseConflicts === undefined
      ? {}
      : {
          program_ids: [...new Set(error.extras.purchaseConflicts.map((c) => c.programId))],
          conflicts: error.extras.purchaseConflicts.map((c) => ({
            program_id: c.programId,
            admission_season: c.admissionSeason,
            state: c.state,
            order_id: c.orderId,
          })),
        }),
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

/** The client-visible cause of a busy database: contention kinds that need different operator reactions stay distinct. */
function contentionDetail(failure: string | undefined): string {
  switch (failure) {
    case 'LOCK_TIMEOUT':
    case 'LOCK_TIMEOUT_L0':
      return 'contention: lock timeout';
    case 'STATEMENT_TIMEOUT':
      return 'contention: statement timeout';
    case 'DEADLOCK':
      return 'contention: deadlock';
    case 'SERIALIZATION':
      return 'contention: serialization failure';
    default:
      return 'contention: database busy';
  }
}

/**
 * Typed infrastructure failures that are a client-visible condition, not a bug (architect ruling item 6): a
 * SERIALIZABLE unit of work that kept losing to concurrent writers is `503` with `Retry-After` (a retry is safe:
 * nothing was committed). Everything else stays an INTERNAL 500.
 */
export function apiErrorOf(error: unknown): ApiError | undefined {
  if (error instanceof ApiError) return error;
  if (error instanceof Error && error.name === 'DbBusyError') {
    return new ApiError(
      'SERVICE_UNAVAILABLE',
      contentionDetail((error as Error & { failure?: string }).failure),
      {
        retryAfterSeconds: 3,
      },
    );
  }
  if (error instanceof Error && error.name === 'DbSessionLostError') {
    return new ApiError('SERVICE_UNAVAILABLE', 'contention: session lost', { retryAfterSeconds: 3 });
  }
  if (error instanceof Error && error.name === 'TxRetriesExhaustedError') {
    // the last attempt's cause names what kept losing (deadlock vs serialization), never a generic label
    const last = (error as Error & { cause?: unknown }).cause;
    const failure =
      last instanceof Error && last.name === 'DbBusyError'
        ? (last as Error & { failure?: string }).failure
        : undefined;
    return new ApiError('SERVICE_UNAVAILABLE', `${contentionDetail(failure)} (retries exhausted)`, {
      retryAfterSeconds: 3,
    });
  }
  if (error instanceof Error && error.name === 'SerializableRetriesExhaustedError') {
    return new ApiError('DEPENDENCY_DEGRADED', 'contention: serialization retries exhausted', {
      retryAfterSeconds: 1,
    });
  }
  return undefined;
}
