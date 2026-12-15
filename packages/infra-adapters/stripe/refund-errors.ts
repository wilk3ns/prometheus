import {
  PaymentProviderError,
  PaymentRejectedError,
  PaymentStateChangedError,
} from '@prometheus/infra-ports';

/**
 * Maps a failed `refunds.create` to the port's vendor-neutral outcome (architect consult-2 Q3). Pure and SDK-free: it reads what the Stripe SDK's own error carries.
 * The SDK sets `type` to its CLASS name (`StripeInvalidRequestError`, `StripeAuthenticationError`, ...) and `rawType` to the API's `error.type` (`invalid_request_error`, ...);
 * a revoked or wrong key is a 401 whose `rawType` is `invalid_request_error`, so the HTTP status counts too (R1b M-32). Both naming schemes are read, the class name first.
 */
export interface StripeErrorShape {
  /** The SDK class name (`error.type` of a `StripeError`). */
  readonly type?: string | undefined;
  /** The API's own `error.type` (`error.rawType` of a `StripeError`). */
  readonly rawType?: string | undefined;
  readonly code?: string | undefined;
  readonly statusCode?: number | undefined;
}

const DISPUTED = new Set(['charge_disputed', 'refund_disputed_payment']);
const ALREADY_DONE = new Set([
  'charge_already_refunded',
  'amount_too_large',
  'payment_intent_unexpected_state',
  'intent_invalid_state',
]);
const ACCOUNT_WIDE = new Set([
  'api_key_expired',
  'secret_key_required',
  'livemode_mismatch',
  'balance_insufficient',
  'anomalous_money_movement_request',
  'action_blocked',
  'inactive_api_operation_confirmation_required',
]);
const TRANSIENT_CODES = new Set(['rate_limit', 'lock_timeout', 'idempotency_key_in_use']);

const AUTH = new Set([
  'StripeAuthenticationError',
  'StripePermissionError',
  'authentication_error',
  'permission_error',
]);
const IDEMPOTENCY = new Set(['StripeIdempotencyError', 'idempotency_error']);
const RATE_LIMIT = new Set(['StripeRateLimitError', 'rate_limit_error']);
const UNAVAILABLE = new Set(['StripeAPIError', 'StripeConnectionError', 'api_error', 'api_connection_error']);
const INVALID = new Set([
  'StripeInvalidRequestError',
  'StripeCardError',
  'invalid_request_error',
  'card_error',
]);

export function mapRefundCreateError(e: StripeErrorShape): Error {
  const code = e.code ?? '';
  const kinds = [e.type ?? '', e.rawType ?? ''];
  const is = (set: ReadonlySet<string>): boolean => kinds.some((k) => set.has(k));
  const label = code || kinds.find((k) => k !== '') || 'unknown';
  if (DISPUTED.has(code)) return new PaymentRejectedError(code, 'DISPUTED');
  if (ALREADY_DONE.has(code)) return new PaymentStateChangedError(code);
  // a key that is revoked, expired or without the permission blocks EVERY refund: the account-wide block, never a retry and never a per-refund rejection
  if (ACCOUNT_WIDE.has(code) || is(AUTH) || e.statusCode === 401 || e.statusCode === 403)
    return new PaymentProviderError(`refund blocked (${label})`, true);
  if (is(IDEMPOTENCY)) return new PaymentRejectedError('idempotency_error', 'REJECTED');
  if (is(RATE_LIMIT) || TRANSIENT_CODES.has(code)) return new PaymentProviderError('refund busy');
  if (is(UNAVAILABLE)) return new PaymentProviderError('refund failed');
  if (is(INVALID)) return new PaymentRejectedError(code === '' ? label : code, 'REJECTED');
  return new PaymentProviderError('refund failed (unknown)');
}

/** `resource_missing` on a stored refund id means OUR id is wrong: permanent. Everything else is transient. */
export function mapRefundLookupError(e: StripeErrorShape): Error {
  return e.code === 'resource_missing'
    ? new PaymentRejectedError('resource_missing', 'REJECTED')
    : new PaymentProviderError('refund lookup failed');
}
