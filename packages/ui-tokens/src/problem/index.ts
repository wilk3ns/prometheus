import type { ErrorCode } from '@prometheus/contracts';
import type { UiLocale } from '../locale.js';
import { ACTION_LABELS, FIELD_HINT, MESSAGES, type ProblemKind } from './messages.js';

/**
 * `@prometheus/ui-tokens/problem`: an RFC 9457 problem (or a transport failure) -> a localized message the UI can show (ENG-T7 M-0 item 4,
 * "RFC 9457 error presenter").
 *
 * Rules it keeps:
 *  - It never shows the server's `title`/`detail`/field messages: those are developer English, may echo input, and are not localized.
 *  - Regulated outcomes (EU-27 gate, minor notice, deletion blocks, a server `notice_copy_key`) are NOT paraphrased here: the message
 *    carries the COPY-U1 keys and the surface renders those strings verbatim from `@prometheus/copy` (ENG-T7 1.1 legal gates).
 *  - A code this build does not know yet falls back by HTTP status, so a new server code degrades to an honest generic message.
 *  - `@prometheus/contracts` is imported for types only (no zod in a browser bundle).
 */

/** Structural input: what `@prometheus/api-client`'s `failureView()` returns, or any problem-shaped object. */
export interface FailureLike {
  readonly status?: number;
  readonly code?: string;
  readonly kind?: 'network' | 'timeout' | 'aborted' | 'malformed';
  readonly field_errors?: readonly { readonly path: string; readonly message: string }[];
  readonly notice_copy_key?: string;
  readonly blocked_reason?: string;
}

/** What the surface should offer next. */
export type ProblemAction =
  'retry' | 'refresh' | 'sign_in' | 'step_up' | 'review' | 'go_back' | 'wait' | 'none';

export interface ProblemMessage {
  readonly kind: ProblemKind;
  readonly title: string;
  readonly body: string;
  readonly action: ProblemAction;
  /** The localized label of `action`, or `null` when the action has no button (`wait`, `none`). */
  readonly actionLabel: string | null;
  readonly tone: 'error' | 'warning';
  /** Field paths the server rejected, each with a localized generic hint (never the server's own message). */
  readonly fieldErrors: readonly { readonly path: string; readonly message: string }[];
  /**
   * COPY-U1 keys the surface MUST render verbatim (via `@prometheus/copy`) in place of `title`/`body` when present: regulated text is
   * never rephrased by this presenter.
   */
  readonly copyKeys: { readonly title?: string; readonly body: string } | null;
}

const BY_CODE: Readonly<Partial<Record<ErrorCode, ProblemKind>>> = {
  VALIDATION_FAILED: 'validation',
  PAYLOAD_TOO_LARGE: 'too_large',
  UNAUTHENTICATED: 'session',
  OIDC_TOKEN_INVALID: 'session',
  TURNSTILE_FAILED: 'verification',
  RATE_LIMITED: 'rate_limited',
  PROFILE_COMPLETION_REQUIRED: 'incomplete',
  EU_RESIDENCY_NOT_SUPPORTED: 'regulated',
  MINOR_NOTICE_ACK_REQUIRED: 'regulated',
  CONSENT_INVALID: 'incomplete',
  // ENG-T7 M-Q: the Art. 9 consent of a health upload and the Stage 6 submission confirmation are required steps of the page
  ART9_CONSENT_REQUIRED: 'incomplete',
  SUBMISSION_CONFIRMATION_REQUIRED: 'incomplete',
  AI_DISCLOSURE_REQUIRED: 'incomplete',
  STATE_CONFLICT: 'conflict',
  ORDER_CLOSING_IN_PROGRESS: 'in_progress',
  NOT_FOUND: 'not_found',
  IDEMPOTENCY_KEY_REUSED: 'conflict',
  VOICE_QUOTA_EXHAUSTED: 'not_possible',
  VOICE_CONCURRENCY: 'unavailable',
  VOICE_SLOT_HELD: 'in_progress',
  VOICE_UNAVAILABLE: 'unavailable',
  WEBHOOK_SIGNATURE_INVALID: 'internal',
  DEPENDENCY_DEGRADED: 'unavailable',
  INTERNAL: 'internal',
  OUT_OF_CATALOG: 'not_possible',
  DEADLINE_BUFFER: 'not_possible',
  MIN_CART_2_APPS_115_EUR: 'not_possible',
  QUOTE_EXPIRED: 'quote_expired',
  PRICE_CHANGED: 'price_changed',
  GUARDIAN_REQUIRED: 'incomplete',
  ATTESTATION_MISSING: 'incomplete',
  LINK_GONE: 'gone',
  SWAP_LOCKED: 'not_possible',
  ACCOUNT_DELETE_PAYMENT_IN_FLIGHT: 'regulated',
  SERVICE_UNAVAILABLE: 'unavailable',
  REFUND_NOT_ALLOWED: 'not_possible',
  ESSAY_REVIEW_CAP_REACHED: 'not_possible',
  SANDBOX_BUSY: 'unavailable',
  CORRECTION_ALREADY_OPEN: 'not_possible',
  IDEMPOTENCY_IN_PROGRESS: 'in_progress',
  FORBIDDEN: 'forbidden',
  STEP_UP_REQUIRED: 'step_up',
  RAW_EXPORT_FORBIDDEN: 'forbidden',
  ROLE_PERMISSION_LOCKED: 'not_possible',
  ROLE_PERMISSION_NO_CHANGE: 'not_possible',
  ROLE_PERMISSION_STALE: 'conflict',
  DUPLICATE_REQUEST: 'conflict',
  STALE_SNAPSHOT: 'conflict',
  REFUND_AWAITING_APPROVAL: 'in_progress',
  BREAK_GLASS_REQUIRED: 'forbidden',
};

function kindByStatus(status: number | undefined): ProblemKind {
  if (status === undefined) return 'internal';
  if (status === 401) return 'session';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 410) return 'gone';
  if (status === 413) return 'too_large';
  if (status === 429) return 'rate_limited';
  if (status === 502 || status === 503 || status === 504) return 'unavailable';
  if (status >= 400 && status < 500) return 'validation';
  return 'internal';
}

const ACTION: Readonly<Record<ProblemKind, ProblemAction>> = {
  network: 'retry',
  timeout: 'retry',
  session: 'sign_in',
  forbidden: 'none',
  step_up: 'step_up',
  verification: 'refresh',
  not_found: 'go_back',
  gone: 'none',
  rate_limited: 'wait',
  validation: 'none',
  incomplete: 'none',
  too_large: 'none',
  conflict: 'refresh',
  in_progress: 'wait',
  price_changed: 'review',
  quote_expired: 'refresh',
  not_possible: 'none',
  unavailable: 'retry',
  internal: 'retry',
  regulated: 'none',
};

/** COPY-U1 keys for the regulated outcomes this presenter must not phrase itself. */
function regulatedCopy(failure: FailureLike): ProblemMessage['copyKeys'] {
  if (failure.notice_copy_key !== undefined && /^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(failure.notice_copy_key))
    return { body: failure.notice_copy_key };
  switch (failure.code) {
    case 'EU_RESIDENCY_NOT_SUPPORTED':
      return { title: 'auth.gate.eu27_ineligible_title', body: 'auth.gate.eu27_ineligible_body' };
    case 'MINOR_NOTICE_ACK_REQUIRED':
      return { body: 'auth.signup.minor_notice' };
    case 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT':
      if (failure.blocked_reason === 'OPEN_PAYMENT_DISPUTE')
        return { body: 'account.delete.blocked_dispute' };
      if (failure.blocked_reason === 'MANUAL_REFUND_PENDING')
        return { body: 'account.delete.blocked_manual_refund' };
      return null;
    default:
      return null;
  }
}

export function problemKind(failure: FailureLike): ProblemKind {
  if (failure.kind === 'network') return 'network';
  if (failure.kind === 'timeout') return 'timeout';
  if (failure.kind === 'malformed') return 'internal';
  const byCode = failure.code === undefined ? undefined : BY_CODE[failure.code as ErrorCode];
  // a regulated code without its copy (e.g. a deletion block whose reason has no COPY-U1 key yet) is shown as a retry-later conflict
  if (byCode === 'regulated' && regulatedCopy(failure) === null) return 'in_progress';
  return byCode ?? kindByStatus(failure.status);
}

/**
 * The localized message for a failure. `aborted` (the caller's own cancellation) is not a failure to show: it maps to `null`.
 */
export function problemMessage(failure: FailureLike, locale: UiLocale): ProblemMessage | null {
  if (failure.kind === 'aborted') return null;
  const kind = problemKind(failure);
  const text = MESSAGES[locale][kind];
  const action = ACTION[kind];
  return {
    kind,
    title: text.title,
    body: text.body,
    action,
    actionLabel: action === 'wait' || action === 'none' ? null : ACTION_LABELS[locale][action],
    tone: kind === 'validation' || kind === 'incomplete' || kind === 'price_changed' ? 'warning' : 'error',
    fieldErrors: (failure.field_errors ?? []).map(({ path }) => ({ path, message: FIELD_HINT[locale] })),
    // a server `notice_copy_key` is honoured whatever the code: the server named the regulated string to show
    copyKeys: regulatedCopy(failure),
  };
}

export type { ProblemKind } from './messages.js';
