import { describe, expect, it } from 'vitest';
import {
  PaymentProviderError,
  PaymentRejectedError,
  PaymentStateChangedError,
} from '@prometheus/infra-ports';
import { mapRefundCreateError, mapRefundLookupError } from '../stripe/refund-errors.js';

/** [T4-G6][consult-2 Q3] one assertion per row of the Stripe `refunds.create` mapping table. */
describe('[Q3] Stripe refunds.create error mapping', () => {
  it.each([
    [{ type: 'api_connection_error' }, 'TRANSIENT'],
    [{ type: 'api_error' }, 'TRANSIENT'],
    [{ type: 'rate_limit_error', code: 'rate_limit' }, 'TRANSIENT'],
    [{ type: 'invalid_request_error', code: 'lock_timeout' }, 'TRANSIENT'],
    [{ type: 'invalid_request_error', code: 'idempotency_key_in_use' }, 'TRANSIENT'],
    [{ type: 'authentication_error', code: 'api_key_expired' }, 'ACCOUNT'],
    [{ type: 'permission_error' }, 'ACCOUNT'],
    [{ type: 'invalid_request_error', code: 'balance_insufficient' }, 'ACCOUNT'],
    [{ type: 'invalid_request_error', code: 'charge_disputed' }, 'DISPUTED'],
    [{ type: 'invalid_request_error', code: 'refund_disputed_payment' }, 'DISPUTED'],
    [{ type: 'invalid_request_error', code: 'charge_already_refunded' }, 'ALREADY_DONE'],
    [{ type: 'invalid_request_error', code: 'amount_too_large' }, 'ALREADY_DONE'],
    [{ type: 'invalid_request_error', code: 'payment_intent_unexpected_state' }, 'ALREADY_DONE'],
    [{ type: 'idempotency_error' }, 'REJECTED'],
    [{ type: 'invalid_request_error', code: 'resource_missing' }, 'REJECTED'],
    [{ type: 'invalid_request_error', code: 'amount_too_small' }, 'REJECTED'],
    [{ type: 'invalid_request_error', code: 'parameter_invalid_integer' }, 'REJECTED'],
    [{ type: 'card_error', code: 'card_declined' }, 'REJECTED'],
  ])('%j -> %s', (input, expected) => {
    const e = mapRefundCreateError(input);
    const got =
      e instanceof PaymentRejectedError
        ? e.kind === 'DISPUTED'
          ? 'DISPUTED'
          : 'REJECTED'
        : e instanceof PaymentStateChangedError
          ? 'ALREADY_DONE'
          : e instanceof PaymentProviderError
            ? e.accountWide
              ? 'ACCOUNT'
              : 'TRANSIENT'
            : 'OTHER';
    expect(got).toBe(expected);
  });

  it('an unknown error shape is transient (never a silent permanent reject)', () => {
    expect(mapRefundCreateError({})).toBeInstanceOf(PaymentProviderError);
  });

  it('a stored refund id that Stripe does not know is permanent; any other lookup error is transient', () => {
    expect(mapRefundLookupError({ code: 'resource_missing' })).toBeInstanceOf(PaymentRejectedError);
    expect(mapRefundLookupError({ type: 'api_error' })).toBeInstanceOf(PaymentProviderError);
  });
});
