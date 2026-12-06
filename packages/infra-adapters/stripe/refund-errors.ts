import {
  PaymentProviderError,
  PaymentRejectedError,
  PaymentStateChangedError,
} from '@prometheus/infra-ports';

/**
 * Maps a failed `refunds.create` to the port's vendor-neutral outcome (architect consult-2 Q3). Pure: it reads the
 * Stripe error `type` and `code` only. Reads (retrieve / list) stay TRANSIENT except `resource_missing` on a stored
 * refund id (`mapRefundLookupError`).
 */
export interface StripeErrorShape {
  readonly type?: string | undefined;
  readonly code?: string | undefined;
  readonly name?: string | undefined;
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

export function mapRefundCreateError(e: StripeErrorShape): Error {
  const code = e.code ?? '';
  const type = e.type ?? '';
  if (DISPUTED.has(code)) return new PaymentRejectedError(code, 'DISPUTED');
  if (ALREADY_DONE.has(code)) return new PaymentStateChangedError(code);
  if (ACCOUNT_WIDE.has(code) || type === 'authentication_error' || type === 'permission_error') {
    return new PaymentProviderError(`refund blocked (${code || type})`, true);
  }
  if (type === 'idempotency_error') return new PaymentRejectedError('idempotency_error', 'REJECTED');
  if (type === 'rate_limit_error' || TRANSIENT_CODES.has(code))
    return new PaymentProviderError('refund busy');
  if (type === 'api_error' || type === 'api_connection_error')
    return new PaymentProviderError('refund failed');
  if (type === 'invalid_request_error' || type === 'card_error') {
    return new PaymentRejectedError(code === '' ? type : code, 'REJECTED');
  }
  return new PaymentProviderError('refund failed (unknown)');
}

/** `resource_missing` on a stored refund id means OUR id is wrong: permanent. Everything else is transient. */
export function mapRefundLookupError(e: StripeErrorShape): Error {
  return e.code === 'resource_missing'
    ? new PaymentRejectedError('resource_missing', 'REJECTED')
    : new PaymentProviderError('refund lookup failed');
}
