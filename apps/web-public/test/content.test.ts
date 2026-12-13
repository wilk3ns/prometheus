import { ENTRIES, LOCALES } from '@prometheus/copy/strings';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { IMPRINT_LINES, IMPRINT_PENDING, LEGAL_DOCUMENTS_PENDING } from '../src/content/legal.js';
import { NAV, TAGLINE } from '../src/content/marketing.js';
import { UI } from '../src/content/ui.js';
import { landingText } from '../src/mockup/content.js';
import { HERO_CHAT_FLOWS, MOCKUP_COPY, STEP_DEMO_COPY } from '../src/mockup/copy.js';

const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const hasVault = VAULT !== undefined && existsSync(join(VAULT, 'marketing'));

/** Every marketing/04 string the site renders, per locale. */
const shipped = (locale: (typeof LOCALES)[number]): string[] => [
  TAGLINE[locale],
  NAV[locale].pricing,
  NAV[locale].faq,
  NAV[locale].signIn,
];

describe('marketing copy (marketing/04, verbatim)', () => {
  it.skipIf(!hasVault)('every shipped string is a byte-exact substring of the vault source', () => {
    const source = readFileSync(
      join(VAULT ?? '', 'marketing/04-multilingual-copy-and-creative-bank.md'),
      'utf8',
    );
    for (const locale of LOCALES) for (const text of shipped(locale)) expect(source).toContain(text);
  });
});

/** Every string leaf of a text tree, with its dotted path. */
const strings = (value: unknown, path = ''): [string, string][] =>
  typeof value === 'string'
    ? [[path, value]]
    : typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([k, v]) => strings(v, path === '' ? k : `${path}.${k}`))
      : [];

const mockupTexts = (locale: (typeof LOCALES)[number]): [string, string][] => [
  ...strings(MOCKUP_COPY[locale], 'copy'),
  ...strings(HERO_CHAT_FLOWS[locale], 'heroChat'),
  ...strings(STEP_DEMO_COPY[locale], 'demo'),
];

/**
 * The mockup slots (en paths) whose text describes permanently dropped scope (FD-2026-11-25B: the browser Co-Pilot / portal pre-fill /
 * "passwords stay yours", WhatsApp delivery and checkout). The founder's directive builds them as designed and has them listed back for a
 * keep/cut call (T7 M-A1R hand-back); this list keeps that set explicit: a new mention fails here until it is listed.
 */
const DROPPED_SCOPE_SLOTS = [
  'copy.dual.states.ready.pill3',
  'copy.dual.states.ready.c3',
  'copy.how.s4Title',
  'copy.how.s4Desc',
  'copy.how.details.0.bullets.2',
  'copy.how.details.3.kicker',
  'copy.how.details.3.badge',
  'copy.how.details.3.lead',
  'copy.how.details.3.bullets.0',
  'copy.how.details.3.bullets.1',
  'copy.how.details.3.bullets.2',
  'copy.control.c2Title',
  'copy.control.c2Desc',
  'copy.proof.q4',
  'copy.proof.q6',
  'copy.pricing.c1B3',
  'copy.pricing.c2B2',
  'copy.pricing.c3B3',
  'copy.faq.q3',
  'copy.faq.a3',
  'copy.faq.a5',
  'heroChat.2.agent',
  'demo.stageTags.3',
  'demo.browser.note',
  'demo.browser.lock',
];
const DROPPED_SCOPE =
  /co-?pilot|whatsapp|passwords?|logins?|own (e-?mail|gmail|browser)|in your browser|inside your browser|inbox|pre-?fill|autofill|auto-filled|fills? (the|each|out)|filled out/i;

describe('landing text (the founder mockup, T7 M-A1R)', () => {
  it('has the same non-empty text slots in az, ru and en', () => {
    const en = mockupTexts('en').map(([path]) => path);
    for (const locale of LOCALES) {
      const texts = mockupTexts(locale);
      expect(texts.map(([path]) => path)).toEqual(en);
      for (const [, text] of texts) expect(text.trim()).not.toBe('');
    }
  });

  it('fills the nav slots with the marketing/04 §1.1 labels and every other slot with the mockup text', () => {
    for (const locale of LOCALES) {
      const text = landingText(locale);
      expect(text.nav).toEqual({
        how: MOCKUP_COPY[locale].nav.how,
        pricing: NAV[locale].pricing,
        faq: NAV[locale].faq,
        login: NAV[locale].signIn,
      });
      expect({ ...text, nav: null }).toEqual({ ...MOCKUP_COPY[locale], nav: null });
    }
  });

  it('lists every en slot that describes dropped scope (founder keep/cut list)', () => {
    const found = mockupTexts('en')
      .filter(([, text]) => DROPPED_SCOPE.test(text))
      .map(([path]) => path);
    expect(found).toEqual(DROPPED_SCOPE_SLOTS);
  });

  it.skipIf(!hasVault)('every mockup string is byte-exact in the vault mockup/app.js at the pin', () => {
    const source = execFileSync('git', ['-C', VAULT ?? '', 'show', '48798e0:mockup/app.js'], {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
    });
    for (const locale of LOCALES)
      for (const [path, text] of mockupTexts(locale))
        // logo values are reduced to their asset key (copy.ts header)
        expect(path.endsWith('.logo') ? `./assets/universities/${text}.` : text, path).toSatisfy(
          (needle: string) => source.includes(needle),
        );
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
