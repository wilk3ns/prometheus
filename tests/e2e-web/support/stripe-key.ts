// The env gate of the Stripe spec (ADR-S-T7-21): a Stripe TEST publishable key and nothing else. Never a committed value.
export const STRIPE_TEST_KEY = /^pk_test_[A-Za-z0-9]+$/;

/** The key from the environment when it is a test key, else null (the spec then skips with its reason). */
export function stripeTestKey(): string | null {
  const key = process.env['STRIPE_TEST_PUBLISHABLE_KEY'] ?? '';
  return STRIPE_TEST_KEY.test(key) ? key : null;
}
