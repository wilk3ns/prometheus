import { ENTRIES, LOCALES } from '@prometheus/copy/strings';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IMPRINT_LINES, IMPRINT_PENDING, LEGAL_DOCUMENTS_PENDING } from '../src/content/legal.js';
import {
  COMPARISON,
  FAQ,
  HERO,
  NAV,
  TAGLINE,
  TRUST_BAR,
  WITHHELD_COMPARISON_ROWS,
} from '../src/content/marketing.js';
import { UI } from '../src/content/ui.js';

const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const hasVault = VAULT !== undefined && existsSync(join(VAULT, 'marketing'));

/** Every marketing string the site renders, per locale. */
const shipped = (locale: (typeof LOCALES)[number]): string[] => [
  TAGLINE[locale],
  NAV[locale].pricing,
  NAV[locale].faq,
  NAV[locale].signIn,
  TRUST_BAR[locale],
  HERO[locale].eyebrow,
  HERO[locale].title,
  HERO[locale].cta,
  HERO[locale].secondary,
  HERO[locale].reassurance,
  COMPARISON[locale].title,
  ...COMPARISON[locale].header,
  ...COMPARISON[locale].rows.flat(),
  ...FAQ[locale].flatMap((item) => [item.q, item.a]),
];

describe('marketing copy (marketing/04, verbatim)', () => {
  it.each(LOCALES)('ships no line that advertises permanently dropped scope (%s)', (locale) => {
    // FD-2026-11-25B / ENG-T7 1.1 item 4: zero Co-Pilot, zero managed inbox, zero WhatsApp
    for (const text of shipped(locale))
      expect(text).not.toMatch(
        /co-?pilot|whatsapp|unimailbox|managed (eu )?inbox|pre-?fill|180[- ]?(day|gün|дн)/i,
      );
  });

  it('withholds exactly the managed-inbox comparison row in every locale', () => {
    expect(WITHHELD_COMPARISON_ROWS).toEqual({
      az: '**Portal şifrələri & e-poçt**',
      ru: '**Доступ к порталам и почте**',
      en: '**Portal Logins & Inbox**',
    });
    for (const locale of LOCALES) {
      expect(COMPARISON[locale].rows).toHaveLength(5);
      expect(COMPARISON[locale].rows.map(([label]) => label)).not.toContain(WITHHELD_COMPARISON_ROWS[locale]);
    }
  });

  it('ships FAQ 1, 3 and 4 in every locale', () => {
    for (const locale of LOCALES) expect(FAQ[locale].map((f) => f.id)).toEqual(['faq-1', 'faq-3', 'faq-4']);
  });

  it.skipIf(!hasVault)('every shipped string is a byte-exact substring of the vault source', () => {
    const source = readFileSync(
      join(VAULT ?? '', 'marketing/04-multilingual-copy-and-creative-bank.md'),
      'utf8',
    );
    for (const locale of LOCALES) for (const text of shipped(locale)) expect(source).toContain(text);
  });
});

describe('legal notice (legal/01 §3.5, verbatim)', () => {
  it.skipIf(!hasVault)('the quoted imprint lines are byte-exact in the vault source', () => {
    const source = readFileSync(
      join(VAULT ?? '', 'legal/01-eu-consumer-rights-checkout-and-az-advertising-compliance.md'),
      'utf8',
    );
    // the two lines the source states in full; the entity and contact values are documented deviations (content/legal.ts)
    for (const line of IMPRINT_LINES.slice(2)) expect(source).toContain(`**${line.term}** ${line.value}`);
    expect(source).toContain(`**${IMPRINT_LINES[0]?.term ?? ''}** Prometheus OÜ`);
  });

  it('never links the defunct EU ODR platform and names both Estonian dispute bodies', () => {
    const all = IMPRINT_LINES.map((l) => l.value).join(' ');
    expect(all).not.toMatch(/ec\.europa\.eu\/consumers\/odr|odr/i);
    expect(all).toContain('https://komisjon.ee');
    expect(all).toContain('https://ttja.ee');
    expect(all).not.toMatch(/\[X+|\[Street|EEX/);
  });

  it('keeps what is missing explicit (release gate input)', () => {
    expect(IMPRINT_PENDING).toEqual(['registry_code', 'registered_address', 'vat_number']);
    expect(LEGAL_DOCUMENTS_PENDING).toEqual(['terms', 'privacy', 'refundPolicy']);
  });
});

describe('UI microcopy (ADR-S-T7-17 parity)', () => {
  const leaves = (value: unknown, path = ''): [string, unknown][] =>
    typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([k, v]) => leaves(v, `${path}.${k}`))
      : [[path, value]];

  it('has the same non-empty keys in az, ru and en', () => {
    const en = leaves(UI.en).map(([k]) => k);
    for (const locale of LOCALES) {
      const entries = leaves(UI[locale]);
      expect(entries.map(([k]) => k)).toEqual(en);
      for (const [, v] of entries) expect(typeof v === 'string' && v.trim() !== '').toBe(true);
    }
  });

  it('the regulated strings the views render exist in COPY-U1', () => {
    for (const key of [
      'footer.legal.disclaimer',
      'msg.marketing_unsubscribed',
      'msg.portal_mute.prompt',
      'msg.portal_mute.accepted',
      'msg.portal_mute.rejected',
      'msg.portal_mute.just_mute',
    ])
      expect(ENTRIES[key]).toBeDefined();
  });
});
