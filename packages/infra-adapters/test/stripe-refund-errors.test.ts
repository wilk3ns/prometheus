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
    [{ rawType: 'api_connection_error' }, 'TRANSIENT'],
    [{ rawType: 'api_error' }, 'TRANSIENT'],
    [{ rawType: 'rate_limit_error', code: 'rate_limit' }, 'TRANSIENT'],
    [{ rawType: 'invalid_request_error', code: 'lock_timeout' }, 'TRANSIENT'],
    [{ rawType: 'invalid_request_error', code: 'idempotency_key_in_use' }, 'TRANSIENT'],
    [{ rawType: 'authentication_error', code: 'api_key_expired' }, 'ACCOUNT'],
    [{ rawType: 'permission_error' }, 'ACCOUNT'],
    [{ rawType: 'invalid_request_error', code: 'balance_insufficient' }, 'ACCOUNT'],
    [{ rawType: 'invalid_request_error', code: 'charge_disputed' }, 'DISPUTED'],
    [{ rawType: 'invalid_request_error', code: 'refund_disputed_payment' }, 'DISPUTED'],
    [{ rawType: 'invalid_request_error', code: 'charge_already_refunded' }, 'ALREADY_DONE'],
    [{ rawType: 'invalid_request_error', code: 'amount_too_large' }, 'ALREADY_DONE'],
    [{ rawType: 'invalid_request_error', code: 'payment_intent_unexpected_state' }, 'ALREADY_DONE'],
    [{ rawType: 'idempotency_error' }, 'REJECTED'],
    [{ rawType: 'invalid_request_error', code: 'resource_missing' }, 'REJECTED'],
    [{ rawType: 'invalid_request_error', code: 'amount_too_small' }, 'REJECTED'],
    [{ rawType: 'invalid_request_error', code: 'parameter_invalid_integer' }, 'REJECTED'],
    [{ rawType: 'card_error', code: 'card_declined' }, 'REJECTED'],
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

  /**
   * [R1b M-32] The shapes the REAL SDK produces (`Stripe.errors.StripeError.generate(raw)` of stripe-node as pinned in this repo; observed with a script, because a test here may not import the SDK:
   * depcruise `vendor-sdk-confined:stripe`): `type` is the CLASS name, `rawType` the API type, and a bad or revoked key is a 401 whose rawType is `invalid_request_error`.
   */
  it.each([
    [
      {
        type: 'StripeInvalidRequestError',
        rawType: 'invalid_request_error',
        code: 'charge_already_refunded',
        statusCode: 400,
      },
      'ALREADY_DONE',
    ],
    [
      {
        type: 'StripeInvalidRequestError',
        rawType: 'invalid_request_error',
        code: 'charge_disputed',
        statusCode: 400,
      },
      'DISPUTED',
    ],
    [
      {
        type: 'StripeInvalidRequestError',
        rawType: 'invalid_request_error',
        code: 'parameter_invalid_integer',
        statusCode: 400,
      },
      'REJECTED',
    ],
    [{ type: 'StripeAuthenticationError', rawType: 'invalid_request_error', statusCode: 401 }, 'ACCOUNT'], // "Invalid API Key provided" (a revoked key)
    [
      {
        type: 'StripeAuthenticationError',
        rawType: 'invalid_request_error',
        code: 'api_key_expired',
        statusCode: 401,
      },
      'ACCOUNT',
    ],
    [{ type: 'StripeAuthenticationError', rawType: 'authentication_error', statusCode: 401 }, 'ACCOUNT'],
    [{ type: 'StripePermissionError', rawType: 'invalid_request_error', statusCode: 403 }, 'ACCOUNT'],
    [{ type: 'StripeIdempotencyError', rawType: 'idempotency_error', statusCode: 400 }, 'REJECTED'],
    [
      {
        type: 'StripeAPIError',
        rawType: 'invalid_request_error',
        code: 'idempotency_key_in_use',
        statusCode: 409,
      },
      'TRANSIENT',
    ],
    [
      { type: 'StripeRateLimitError', rawType: 'rate_limit_error', code: 'rate_limit', statusCode: 429 },
      'TRANSIENT',
    ],
    [
      {
        type: 'StripeRateLimitError',
        rawType: 'invalid_request_error',
        code: 'lock_timeout',
        statusCode: 429,
      },
      'TRANSIENT',
    ],
    [{ type: 'StripeAPIError', rawType: 'api_error', statusCode: 500 }, 'TRANSIENT'],
    [{ type: 'StripeConnectionError' }, 'TRANSIENT'],
  ])('SDK shape %j -> %s', (input, expected) => {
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

  it('control: the OLD input (the class name read as if it were the API type) classified an authentication error as a per-refund rejection or a transient; it is now account-wide', () => {
    // what the adapter used to pass: only `{ type: <class name>, code }`; with no rawType and no statusCode the 401 above is indistinguishable from an unknown error
    expect(mapRefundCreateError({ type: 'StripeAuthenticationError' })).toMatchObject({ accountWide: true });
    expect(mapRefundCreateError({ statusCode: 401 })).toMatchObject({ accountWide: true });
  });

  it('an unknown error shape is transient (never a silent permanent reject)', () => {
    expect(mapRefundCreateError({})).toBeInstanceOf(PaymentProviderError);
  });

  it('a stored refund id that Stripe does not know is permanent; any other lookup error is transient', () => {
    expect(mapRefundLookupError({ code: 'resource_missing' })).toBeInstanceOf(PaymentRejectedError);
    expect(mapRefundLookupError({ rawType: 'api_error' })).toBeInstanceOf(PaymentProviderError);
  });
});
