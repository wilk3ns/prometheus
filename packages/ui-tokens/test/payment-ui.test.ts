// DECISIONS 2026-12-17 interim: the SDK-free payment-ui subpath. The vendor-mocked adapter tests of each app (apps/web-public and
// apps/web-app test/stripe-adapter.test.ts) pin the load order, key gate, Elements options and the full outcome table through their thin
// adapters; this file pins what belongs to the shared module alone.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createStripePaymentUi,
  isSoftDeclineCode,
  outcomeOf,
  PaymentUiUnavailableError,
  SOFT_DECLINE_CODES,
  STRIPE_LOCALE,
  type ElementsLike,
  type LoadStripeLike,
} from '../src/payment-ui/index.js';

describe('payment-ui (shared, SDK-free)', () => {
  it('never imports the Stripe SDK: each app passes `loadStripe` in (lint:deps keeps the SDK in adapters/prod)', () => {
    const source = readFileSync(join(import.meta.dirname, '../src/payment-ui/index.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]@stripe\//);
    expect(source).not.toMatch(/import\(\s*['"]@stripe\//);
  });

  it('the six ux/01 Block 6 tokens, nothing else', () => {
    expect(SOFT_DECLINE_CODES).toHaveLength(6);
    expect(isSoftDeclineCode('card_declined')).toBe(true);
    expect(isSoftDeclineCode('incorrect_cvc')).toBe(false);
    expect(isSoftDeclineCode(undefined)).toBe(false);
  });

  it('a result with neither an error nor an intent is unconfirmed, never success', () => {
    expect(outcomeOf({})).toEqual({ kind: 'unconfirmed' });
  });

  it('Stripe has no Azerbaijani: az follows the browser (auto)', () => {
    expect(STRIPE_LOCALE).toEqual({ az: 'auto', ru: 'ru', en: 'en' });
  });

  it('refuses a non-test key before the injected loadStripe is ever called', async () => {
    const load = vi.fn() as unknown as LoadStripeLike<ElementsLike>;
    const port = createStripePaymentUi(load, { publishableKey: 'pk_live_1', returnUrl: () => '/' });
    await expect(
      port.mount(document.createElement('div'), { locale: 'en', amountCents: 100 }),
    ).rejects.toBeInstanceOf(PaymentUiUnavailableError);
    expect(load).not.toHaveBeenCalled();
  });
});
