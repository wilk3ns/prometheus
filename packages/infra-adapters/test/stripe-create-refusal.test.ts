import Stripe from 'stripe';
import { describe, expect, it } from 'vitest';
import { definiteRefusal } from '../stripe/stripe-payments.js';

const err = (raw: Record<string, unknown>) => Stripe.errors.StripeError.generate(raw);

/** [T7-M-R][founder directive 2026-12-17] which PaymentIntent create failures are a DEFINITE refusal (the order may close) and which leave the outcome UNKNOWN (the order stays open, same key). */
describe('[T7-M-R] PaymentIntent create: definite refusal vs unknown outcome', () => {
  it.each([
    [{ type: 'invalid_request_error', code: 'amount_too_small', statusCode: 400 }, 'amount_too_small'],
    [{ type: 'authentication_error', statusCode: 401 }, 'http_401'],
    [{ type: 'permission_error', statusCode: 403 }, 'http_403'],
    [{ type: 'invalid_request_error', statusCode: 404 }, 'http_404'],
  ])('%j is a definite refusal', (raw, code) => {
    expect(definiteRefusal(err(raw))).toBe(code);
  });

  it.each([
    [{ type: 'api_error', statusCode: 500 }],
    [{ type: 'api_error', statusCode: 503 }],
    [{ type: 'invalid_request_error', code: 'idempotency_key_in_use', statusCode: 409 }],
    [{ type: 'invalid_request_error', code: 'lock_timeout', statusCode: 400 }],
    [{ type: 'rate_limit_error', statusCode: 429 }],
    [{ type: 'invalid_request_error', statusCode: 408 }],
    [{ type: 'idempotency_error', statusCode: 400 }],
  ])('%j leaves the outcome unknown', (raw) => {
    expect(definiteRefusal(err(raw))).toBeUndefined();
  });

  it('a connection failure or a non-Stripe error is unknown', () => {
    expect(
      definiteRefusal(new Stripe.errors.StripeConnectionError({ message: 'x', type: 'api_error' })),
    ).toBeUndefined();
    expect(definiteRefusal(new Error('boom'))).toBeUndefined();
  });
});
