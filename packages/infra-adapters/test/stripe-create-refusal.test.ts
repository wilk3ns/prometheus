import { describe, expect, it } from 'vitest';
import { definiteRefusal } from '../stripe/create-refusal.js';

/** The SDK error fields the classifier reads (`type` is the SDK class name, as `stripe` sets it). */
const err = (type: string, statusCode: number, code?: string) => ({
  type,
  statusCode,
  ...(code === undefined ? {} : { code }),
});

/** [T7-M-R][founder directive 2026-12-17] which PaymentIntent create failures are a DEFINITE refusal (the order may close) and which leave the outcome UNKNOWN (the order stays open, same key). */
describe('[T7-M-R] PaymentIntent create: definite refusal vs unknown outcome', () => {
  it.each([
    [err('StripeInvalidRequestError', 400, 'amount_too_small'), 'amount_too_small'],
    [err('StripeAuthenticationError', 401), 'http_401'],
    [err('StripePermissionError', 403), 'http_403'],
    [err('StripeInvalidRequestError', 404), 'http_404'],
  ])('%j is a definite refusal', (raw, code) => {
    expect(definiteRefusal(raw)).toBe(code);
  });

  it.each([
    [err('StripeAPIError', 500)],
    [err('StripeAPIError', 503)],
    [err('StripeInvalidRequestError', 409, 'idempotency_key_in_use')],
    [err('StripeInvalidRequestError', 400, 'lock_timeout')],
    [err('StripeRateLimitError', 429)],
    [err('StripeInvalidRequestError', 408)],
    [err('StripeIdempotencyError', 400)],
    [{ type: 'StripeConnectionError' }],
  ])('%j leaves the outcome unknown', (raw) => {
    expect(definiteRefusal(raw)).toBeUndefined();
  });

  it('a non-Stripe error, null or a string is unknown', () => {
    expect(definiteRefusal(new Error('boom'))).toBeUndefined();
    expect(definiteRefusal(null)).toBeUndefined();
    expect(definiteRefusal('x')).toBeUndefined();
  });
});
