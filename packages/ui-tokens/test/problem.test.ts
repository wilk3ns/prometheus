import type { ErrorCode } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';
import { UI_LOCALES } from '../src/locale.js';
import { MESSAGES } from '../src/problem/messages.js';
import { problemKind, problemMessage } from '../src/problem/index.js';

// Every ErrorCode of contracts at the time of writing (errors.ts). The presenter must give each a deliberate kind; a code added later
// still gets an honest status fallback (last test).
const CODES: readonly ErrorCode[] = [
  'VALIDATION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHENTICATED',
  'OIDC_TOKEN_INVALID',
  'TURNSTILE_FAILED',
  'RATE_LIMITED',
  'PROFILE_COMPLETION_REQUIRED',
  'EU_RESIDENCY_NOT_SUPPORTED',
  'MINOR_NOTICE_ACK_REQUIRED',
  'CONSENT_INVALID',
  'AI_DISCLOSURE_REQUIRED',
  'STATE_CONFLICT',
  'NOT_FOUND',
  'IDEMPOTENCY_KEY_REUSED',
  'VOICE_QUOTA_EXHAUSTED',
  'VOICE_CONCURRENCY',
  'VOICE_SLOT_HELD',
  'VOICE_UNAVAILABLE',
  'WEBHOOK_SIGNATURE_INVALID',
  'DEPENDENCY_DEGRADED',
  'INTERNAL',
  'OUT_OF_CATALOG',
  'DEADLINE_BUFFER',
  'MIN_CART_2_APPS_115_EUR',
  'QUOTE_EXPIRED',
  'PRICE_CHANGED',
  'GUARDIAN_REQUIRED',
  'ATTESTATION_MISSING',
  'LINK_GONE',
  'SWAP_LOCKED',
  'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
  'SERVICE_UNAVAILABLE',
  'REFUND_NOT_ALLOWED',
  'ESSAY_REVIEW_CAP_REACHED',
  'SANDBOX_BUSY',
  'CORRECTION_ALREADY_OPEN',
  'IDEMPOTENCY_IN_PROGRESS',
  'FORBIDDEN',
  'STEP_UP_REQUIRED',
  'RAW_EXPORT_FORBIDDEN',
  'ROLE_PERMISSION_LOCKED',
  'ROLE_PERMISSION_NO_CHANGE',
  'ROLE_PERMISSION_STALE',
  'DUPLICATE_REQUEST',
  'STALE_SNAPSHOT',
  'REFUND_AWAITING_APPROVAL',
  'BREAK_GLASS_REQUIRED',
  'ART9_CONSENT_REQUIRED',
  'SUBMISSION_CONFIRMATION_REQUIRED',
];

describe('RFC 9457 -> localized message', () => {
  it('ENG-T7 M-Q: a missing Art. 9 consent or submission confirmation reads as a missing step, not by its 422 status (control)', () => {
    for (const code of ['ART9_CONSENT_REQUIRED', 'SUBMISSION_CONFIRMATION_REQUIRED'] as const)
      expect(problemMessage({ status: 422, code }, 'en')?.kind).toBe('incomplete');
    expect(problemMessage({ status: 422 }, 'en')?.kind).not.toBe('incomplete');
  });

  it.each(UI_LOCALES)(
    'has a non-empty title and body for every kind in %s (regulated bodies come from copy)',
    (locale) => {
      for (const [kind, text] of Object.entries(MESSAGES[locale])) {
        expect(text.title, `${locale}.${kind}`).not.toBe('');
        if (kind !== 'regulated') expect(text.body, `${locale}.${kind}`).not.toBe('');
      }
    },
  );

  it.each(UI_LOCALES)('maps every contracts ErrorCode to a message in %s', (locale) => {
    for (const code of CODES) {
      const message = problemMessage({ status: 400, code }, locale);
      expect(message, code).not.toBeNull();
      expect(message?.title, code).not.toBe('');
    }
  });

  it('never shows the server title, detail or field message', () => {
    const message = problemMessage(
      {
        status: 422,
        code: 'VALIDATION_FAILED',
        field_errors: [{ path: 'guardian_email', message: 'Invalid email "<script>"' }],
      },
      'az',
    );
    expect(message?.fieldErrors).toEqual([{ path: 'guardian_email', message: 'Bu xananı yoxlayın.' }]);
    expect(JSON.stringify(message)).not.toContain('<script>');
  });

  it('offers re-confirmation for a 409 PRICE_CHANGED, never a recomputed price', () => {
    const message = problemMessage({ status: 409, code: 'PRICE_CHANGED' }, 'en');
    expect(message).toMatchObject({
      kind: 'price_changed',
      action: 'review',
      actionLabel: 'Review the new total',
    });
    expect(message?.body).not.toMatch(/\d/);
  });

  it('hands regulated outcomes to COPY-U1 keys instead of phrasing them', () => {
    expect(problemMessage({ status: 403, code: 'EU_RESIDENCY_NOT_SUPPORTED' }, 'ru')?.copyKeys).toEqual({
      title: 'auth.gate.eu27_ineligible_title',
      body: 'auth.gate.eu27_ineligible_body',
    });
    expect(problemMessage({ status: 422, code: 'MINOR_NOTICE_ACK_REQUIRED' }, 'en')?.copyKeys).toEqual({
      body: 'auth.signup.minor_notice',
    });
    expect(
      problemMessage(
        { status: 409, code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT', blocked_reason: 'OPEN_PAYMENT_DISPUTE' },
        'az',
      )?.copyKeys,
    ).toEqual({ body: 'account.delete.blocked_dispute' });
    expect(
      problemMessage(
        { status: 422, code: 'CONSENT_INVALID', notice_copy_key: 'checkout.vat.beta_notice' },
        'en',
      )?.copyKeys,
    ).toEqual({ body: 'checkout.vat.beta_notice' });
    expect(problemMessage({ status: 422, code: 'CONSENT_INVALID' }, 'en')?.copyKeys).toBeNull();
  });

  it('degrades a regulated code without copy to an honest retry-later message', () => {
    const message = problemMessage(
      { status: 409, code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT', blocked_reason: 'SETTLEMENT_IN_FLIGHT' },
      'en',
    );
    expect(message).toMatchObject({ kind: 'in_progress', copyKeys: null });
  });

  it('maps transport failures and ignores the caller abort', () => {
    expect(problemKind({ kind: 'network' })).toBe('network');
    expect(problemKind({ kind: 'timeout' })).toBe('timeout');
    expect(problemKind({ kind: 'malformed' })).toBe('internal');
    expect(problemMessage({ kind: 'aborted' }, 'en')).toBeNull();
  });

  it.each([
    [401, 'session'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [410, 'gone'],
    [413, 'too_large'],
    [418, 'validation'],
    [429, 'rate_limited'],
    [500, 'internal'],
    [503, 'unavailable'],
  ] as const)('falls back by status for an unknown code (%i -> %s)', (status, kind) => {
    expect(problemKind({ status, code: 'SOME_FUTURE_CODE' })).toBe(kind);
  });
});
