import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { copySha256 } from '@prometheus/copy';
import type { ProfileCompletionRequest } from '@prometheus/contracts';
import { adultCutoffDate, isMinor } from '../src/modules/identity/index.js';
import { decideProfileCompletion } from '../src/modules/identity/domain/profile-completion.js';

describe('[T3-G4] isMinor(dob, nowUtc): PostgreSQL `date - interval 18 years` semantics', () => {
  it('turns 18 exactly on the 18th birthday (UTC day)', () => {
    expect(isMinor('2008-11-29', new Date('2026-11-29T00:00:00Z'))).toBe(false);
    expect(isMinor('2008-11-30', new Date('2026-11-29T23:59:59Z'))).toBe(true);
  });

  it('clamps Feb 29 like PostgreSQL (2026-02-28 - 18y = 2008-02-28)', () => {
    expect(adultCutoffDate(new Date('2026-02-28T12:00:00Z'))).toBe('2008-02-28');
    expect(isMinor('2008-02-29', new Date('2026-02-28T12:00:00Z'))).toBe(true);
    expect(isMinor('2008-02-29', new Date('2026-03-01T00:00:00Z'))).toBe(false);
    expect(adultCutoffDate(new Date('2024-02-29T12:00:00Z'))).toBe('2006-02-28');
  });

  it('uses the UTC calendar day of the instant, never the local zone', () => {
    // 2026-11-28T23:30-01:00 is 2026-11-29 UTC
    expect(isMinor('2008-11-29', new Date('2026-11-28T23:30:00-01:00'))).toBe(false);
  });

  it('property: equals the field-wise reference rule for random instants', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('1990-01-01T00:00:00Z'),
          max: new Date('2040-12-31T23:59:59Z'),
          noInvalidDate: true,
        }),
        fc.integer({ min: -400, max: 400 }),
        (now, offsetDays) => {
          const cutoff = adultCutoffDate(now);
          const dob = new Date(Date.parse(`${cutoff}T00:00:00Z`) + offsetDays * 86_400_000)
            .toISOString()
            .slice(0, 10);
          expect(isMinor(dob, now)).toBe(dob > cutoff);
        },
      ),
      { numRuns: 2_000 },
    );
  });
});

const base = (over: Partial<ProfileCompletionRequest> = {}): ProfileCompletionRequest => ({
  full_name_latin: 'Aysel Mammadova',
  dob: '2000-01-01',
  citizenship_country: 'AZ',
  residence_country: 'AZ',
  preferred_language: 'az',
  consents: [
    {
      kind: 'TERMS_PRIVACY',
      copy_key: 'auth.signup.terms',
      copy_sha256: copySha256('az', 'auth.signup.terms'),
    },
    {
      kind: 'NON_EU_CONFIRM',
      copy_key: 'auth.signup.non_eu_confirm',
      copy_sha256: copySha256('az', 'auth.signup.non_eu_confirm'),
    },
  ],
  ...over,
});
const NOW = new Date('2026-11-29T10:00:00Z');
const decide = (r: ProfileCompletionRequest) => decideProfileCompletion(r, NOW, (l, k) => copySha256(l, k));

describe('[T3-G4] profile completion decision (EU-27 -> <18 ack -> COPY-U1 consents)', () => {
  it('accepts an adult non-EU applicant and records exactly TERMS_PRIVACY + NON_EU_CONFIRM', () => {
    const d = decide(base());
    expect(d.ok && d.consents.map((c) => c.kind)).toEqual(['TERMS_PRIVACY', 'NON_EU_CONFIRM']);
  });

  it('blocks every EU-27 citizenship or residence first', () => {
    for (const cc of ['DE', 'IT', 'PL', 'HU', 'GR', 'EE']) {
      expect(decide(base({ citizenship_country: cc }))).toEqual({ ok: false, reason: 'EU_RESIDENCY' });
      expect(decide(base({ residence_country: cc, dob: '2012-01-01' }))).toEqual({
        ok: false,
        reason: 'EU_RESIDENCY',
      });
    }
  });

  it('requires the minor notice hash of the chosen locale for <18 and then records MINOR_NOTICE', () => {
    expect(decide(base({ dob: '2010-02-15' }))).toEqual({ ok: false, reason: 'MINOR_ACK_REQUIRED' });
    const wrongLocale = { copy_sha256: copySha256('en', 'auth.signup.minor_notice') };
    expect(decide(base({ dob: '2010-02-15', minor_notice_ack: wrongLocale }))).toEqual({
      ok: false,
      reason: 'MINOR_ACK_REQUIRED',
    });
    const d = decide(
      base({
        dob: '2010-02-15',
        minor_notice_ack: { copy_sha256: copySha256('az', 'auth.signup.minor_notice') },
      }),
    );
    expect(d.ok && d.consents.map((c) => c.kind)).toContain('MINOR_NOTICE');
  });

  it('rejects a consent hash that is not the exact COPY-U1 string, and marketing entries without opt-in', () => {
    const bad = base({
      consents: [
        { kind: 'TERMS_PRIVACY', copy_key: 'auth.signup.terms', copy_sha256: 'a'.repeat(64) },
        base().consents[1]!,
      ],
    });
    expect(decide(bad).ok).toBe(false);
    const stray = base({
      consents: [
        ...base().consents,
        {
          kind: 'MARKETING_TELEGRAM',
          copy_key: 'auth.consent.marketing_telegram',
          copy_sha256: copySha256('az', 'auth.consent.marketing_telegram'),
        },
      ],
    });
    expect(decide(stray).ok).toBe(false);
  });

  it('marketing opt-in requires the matching auth.consent.marketing_* entry (B2)', () => {
    const optIn = { telegram: true, whatsapp: false, email: true };
    expect(decide(base({ marketing_opt_in: optIn })).ok).toBe(false);
    const d = decide(
      base({
        marketing_opt_in: optIn,
        consents: [
          ...base().consents,
          {
            kind: 'MARKETING_TELEGRAM',
            copy_key: 'auth.consent.marketing_telegram',
            copy_sha256: copySha256('az', 'auth.consent.marketing_telegram'),
          },
          {
            kind: 'MARKETING_EMAIL',
            copy_key: 'auth.consent.marketing_email',
            copy_sha256: copySha256('az', 'auth.consent.marketing_email'),
          },
        ],
      }),
    );
    expect(d.ok && d.consents.map((c) => c.kind)).toEqual([
      'TERMS_PRIVACY',
      'NON_EU_CONFIRM',
      'MARKETING_TELEGRAM',
      'MARKETING_EMAIL',
    ]);
  });
});
