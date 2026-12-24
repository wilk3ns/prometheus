import { ENTRIES, LOCALES } from '@prometheus/copy/strings';
import { UI_LOCALES } from '@prometheus/ui-tokens/locale';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUPPORT_EMAIL } from '../src/config.js';
import { sitePageHref } from '../src/content/inline.js';
import { IMPRINT_PENDING, LEGAL_DOCUMENTS_PENDING, imprintLines, legalPage } from '../src/content/legal.js';
import { LEGAL_PAGES } from '../src/content/legal-pages.generated.js';
import { NAV } from '../src/content/marketing.js';
import { UI } from '../src/content/ui.js';
import { landingChat, landingDemo, landingText } from '../src/mockup/content.js';
import { DEMO_RAIL_TITLE, FOUNDER_LINES } from '../src/mockup/founder-copy.js';
import { HERO_CHAT_FLOWS, MOCKUP_COPY, STEP_DEMO_COPY } from '../src/mockup/copy.js';
import { WORDMARK_PATH } from '../src/mockup/wordmark.js';
import { PAY_UI } from '../src/pay/copy.js';
import { MOCKUP_PAY } from '../src/pay/pay-copy.js';
import { PAY_FOUNDER_LINES, PAY_TEXT } from '../src/pay/pay-founder-copy.js';
import {
  SUPPORT_EMAIL as PAY_SUPPORT_EMAIL,
  WORDMARK_PATH as PAY_WORDMARK,
  sitePath,
} from '../src/pay/site.js';
import { localePath } from '../src/routing.js';
import { WIKI } from '../src/wiki/copy.js';

const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const hasVault = VAULT !== undefined && existsSync(join(VAULT, 'marketing'));

/** Every marketing/04 string the site renders, per locale. */
const shipped = (locale: (typeof LOCALES)[number]): string[] => [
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
 * The mockup slots (en paths) whose text described permanently dropped scope (FD-2026-11-25B: the browser Co-Pilot / portal autofill,
 * WhatsApp delivery and checkout). The founder decided (DECISIONS 2026-12-14 "landing copy for dropped scope") to replace each with the
 * counselor-guided applying text (mockup/founder-copy.ts). The raw mockup still carries them (its vault parity holds); the rendered
 * landing carries NONE of them in any locale.
 */
const DROPPED_SCOPE_SLOTS = [
  'copy.dual.states.ready.pill3',
  'copy.how.s4Title',
  'copy.how.s4Desc',
  'copy.how.details.0.bullets.2',
  'copy.how.details.3.kicker',
  'copy.how.details.3.lead',
  'copy.how.details.3.bullets.0',
  'copy.how.details.3.bullets.2',
  'copy.control.c2Desc',
  'copy.proof.q4',
  'copy.pricing.c1B3',
  'copy.pricing.c2B2',
  'copy.pricing.c3B3',
  'copy.faq.a3',
  'copy.faq.a5',
  'heroChat.2.agent',
  'demo.stageTags.3',
  'demo.browser.note',
];
/** A dropped-scope claim in any of the three languages (Co-Pilot, autofill, the browser as the place of applying, WhatsApp). */
const DROPPED_SCOPE =
  /co-?pilot|whatsapp|auto-?fill|pre-?fill|fills? (the|each|out)|filled out|(in|inside) (your|my) (own )?browser|own browser|brauzer|браузер|заполняет|doldurur/i;

const renderedTexts = (locale: (typeof LOCALES)[number]): [string, string][] => [
  ...strings(landingText(locale), 'copy'),
  ...strings(landingChat(locale), 'heroChat'),
  ...strings(landingDemo(locale), 'demo'),
  ['demo.rail', DEMO_RAIL_TITLE[locale]],
];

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
      // every slot is the mockup's, except the founder decision's replacements (mockup/founder-copy.ts)
      const founder = new Set(FOUNDER_LINES.map((l) => l.path));
      for (const [path, value] of strings({ ...text, nav: null }, 'copy'))
        if (!founder.has(path)) expect(value, path).toBe(new Map(mockupTexts(locale)).get(path));
    }
  });

  it('failing control: the raw mockup text still describes the dropped scope at exactly the listed en slots', () => {
    const found = mockupTexts('en')
      .filter(([, text]) => DROPPED_SCOPE.test(text))
      .map(([path]) => path);
    expect(found).toEqual(DROPPED_SCOPE_SLOTS);
    // the old lines, one per language, are caught (the detector is not blind in az/ru)
    for (const old of [
      'Brauzer Co-Pilot + pulsuz dəyişmə',
      'Подача в твоём браузере',
      '1-tap WhatsApp / Telegram parent checkout',
      'Co-Pilot formaları yanında doldurur.',
    ])
      expect(DROPPED_SCOPE.test(old), old).toBe(true);
  });

  it('founder decision 2026-12-14: the rendered landing carries none of the dropped-scope claims, in any locale', () => {
    for (const locale of LOCALES) {
      const offending = renderedTexts(locale).filter(([, text]) => DROPPED_SCOPE.test(text));
      expect(offending, locale).toEqual([]);
    }
  });

  it('founder decision 2026-12-14: every replaced slot exists, is non-empty in az/ru/en and differs from the mockup', () => {
    for (const line of FOUNDER_LINES)
      for (const locale of LOCALES) {
        const mockup = new Map(mockupTexts(locale)).get(line.path);
        const rendered = new Map(renderedTexts(locale)).get(line.path);
        expect(mockup, `${locale} ${line.path} is a mockup slot`).toBeDefined();
        expect(rendered?.trim(), `${locale} ${line.path}`).not.toBe('');
        expect(rendered, `${locale} ${line.path}`).not.toBe(mockup);
      }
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

const DOCUMENTS = ['terms', 'privacy', 'refundPolicy'] as const;

/** The text of a legal text as a reader sees it: Markdown markers and line structure removed. */
const plain = (text: string): string =>
  text
    .replace(/^(?:#### )?(?: *- | *\d+\. )?/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

describe('legal pages (legal/03, verbatim az/ru/en)', () => {
  it.skipIf(!hasVault)('every text and imprint cell is byte-exact in the vault source', () => {
    const source = readFileSync(
      join(VAULT ?? '', 'legal/03-public-legal-pages-trilingual.md'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    for (const locale of LOCALES) {
      for (const id of DOCUMENTS) {
        const { title, text } = LEGAL_PAGES.documents[id][locale];
        expect(source).toContain(`(\`${locale}\`) — ${title}\n\n${text}\n`);
      }
      for (const line of imprintLines(locale)) {
        expect(source).toContain(`| \`${line.field}\` | \`${locale}\` | \`${line.term}\` |`);
        expect(source).toContain(line.value);
      }
    }
  });

  it('every text hashes to its recorded SHA-256, and splitting it into blocks loses no word', () => {
    for (const locale of LOCALES)
      for (const id of DOCUMENTS) {
        const { sha256, text } = LEGAL_PAGES.documents[id][locale];
        expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(sha256);
        const { blocks } = legalPage(id, locale);
        const shown = blocks.flatMap((b) =>
          b.kind === 'heading' || b.kind === 'paragraph'
            ? [b.text]
            : b.items.flatMap((item) => [...item.lines, ...item.steps]),
        );
        expect(plain(shown.join('\n')), `${id} ${locale}`).toBe(plain(text));
      }
  });

  it('the block structure is the same in every locale (headings, lists, nested steps)', () => {
    const shape = (id: (typeof DOCUMENTS)[number], locale: (typeof LOCALES)[number]) =>
      legalPage(id, locale).blocks.map((b) =>
        b.kind === 'heading' || b.kind === 'paragraph'
          ? b.kind
          : [b.kind, b.items.map((i) => [i.lines.length, i.steps.length])],
      );
    for (const id of DOCUMENTS)
      for (const locale of LOCALES) expect(shape(id, locale), `${id} ${locale}`).toEqual(shape(id, 'en'));
    // failing control for the nesting: Scenario A's two choices are steps of one item
    expect(
      legalPage('refundPolicy', 'en').blocks.some(
        (b) => b.kind === 'bullets' && b.items.some((i) => i.steps.length === 2),
      ),
    ).toBe(true);
  });

  it('a link in a legal text names the same page in its own locale; an unknown page fails the build', () => {
    expect(sitePageHref('/refund-policy')).toBe('/en/refund-policy/');
    expect(sitePageHref('/az/refund-policy')).toBe('/az/refund-policy/');
    expect(sitePageHref('/ru/refund-policy')).toBe('/ru/refund-policy/');
    expect(() => sitePageHref('/no-such-page')).toThrow(/unknown page/);
    expect(() => sitePageHref('//evil.example')).toThrow(/unknown page/);
  });

  it('never links the defunct EU ODR platform, names both Estonian dispute bodies, ships no placeholder', () => {
    for (const locale of LOCALES) {
      const imprint = imprintLines(locale)
        .map((l) => `${l.term} ${l.value}`)
        .join('\n');
      const all = [imprint, ...DOCUMENTS.map((id) => LEGAL_PAGES.documents[id][locale].text)].join('\n');
      expect(all).not.toMatch(/ec\.europa\.eu\/consumers\/odr|\bodr\b/i);
      expect(imprint).toContain('https://komisjon.ee');
      expect(imprint).toContain('https://ttja.ee');
      expect(all).not.toMatch(/\[X+|\[Street|EEX|\{IMPRINT/);
      expect(imprint).toContain(SUPPORT_EMAIL);
    }
  });

  it('keeps what is missing explicit (release gate input)', () => {
    expect(IMPRINT_PENDING).toEqual(['registry_code', 'registered_address', 'vat_number']);
    expect(LEGAL_DOCUMENTS_PENDING).toEqual([]);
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
      'msg.portal_mute.confirmed',
    ])
      expect(ENTRIES[key]).toBeDefined();
  });
});

/**
 * Founder decision 2026-12-15 "Telegram only (no WhatsApp anywhere)": no string rendered on the landing or on pay. names WhatsApp, in
 * any locale or script. Rendered = the landing text (mockup + founder lines), the site UI microcopy, the pay. text (mockup + founder
 * lines + pay. UI), the SEO wiki text, and the COPY-U1 families these two surfaces render (`checkout.*`, `parent.*`, `footer.*`, `msg.*`).
 */
const WHATSAPP = /wh?ats\s*-?\s*app|vatsap|в[оа]тс[ао]?п|уотсап/i;

/** A copy function rendered with placeholder arguments (R3b c2 NIT-C: the wiki text has templated lines). */
const templated = (value: unknown, path: string): [string, string][] =>
  Object.entries(value as Record<string, unknown>).flatMap(([k, v]): [string, string][] => {
    const at = `${path}.${k}`;
    if (typeof v === 'function') return [[at, String((v as (...a: string[]) => unknown)('X', 'Y', 'Z'))]];
    if (typeof v === 'string') return [[at, v]];
    return typeof v === 'object' && v !== null ? templated(v, at) : [];
  });

describe('Telegram only (founder decision 2026-12-15)', () => {
  const surfaceTexts = (locale: (typeof LOCALES)[number]): [string, string][] => [
    ...renderedTexts(locale),
    ...strings(UI[locale], 'ui'),
    ...strings(PAY_TEXT[locale], 'pay'),
    ...strings(PAY_UI[locale], 'payUi'),
    // R3b c2 NIT-C: the SEO wiki's own text, templated lines included
    ...templated(WIKI[locale], 'wiki'),
    ...Object.entries(ENTRIES)
      .filter(([key]) => /^(checkout|parent|footer|msg)\./.test(key))
      .map(([key, entry]): [string, string] => [key, entry.text[locale]]),
  ];

  it('reads the wiki text, templated lines included (failing control for R3b c2 NIT-C)', () => {
    const wiki = templated(WIKI.en, 'wiki');
    expect(wiki.length).toBeGreaterThan(30);
    expect(wiki.some(([, text]) => text.includes('Universities in X'))).toBe(true);
    const bad = templated({ a: { b: (x: string) => `Message us on WhatsApp in ${x}` } }, 'wiki');
    expect(bad.filter(([, text]) => WHATSAPP.test(text))).toEqual([
      ['wiki.a.b', 'Message us on WhatsApp in X'],
    ]);
  });

  it('no rendered landing or pay. string names WhatsApp, in az, ru or en', () => {
    for (const locale of LOCALES) {
      const texts = surfaceTexts(locale);
      expect(texts.length).toBeGreaterThan(150);
      expect(
        texts.filter(([, text]) => WHATSAPP.test(text)),
        locale,
      ).toEqual([]);
    }
  });

  it('failing control: the detector catches every spelling, and the mockup text it replaced', () => {
    for (const bad of [
      'WhatsApp',
      'whatsapp',
      'Whats App',
      'WHATSAPP-da',
      'Вотсап',
      'в ватсап',
      'WhatsApp-da cavab verir',
    ])
      expect(WHATSAPP.test(bad), bad).toBe(true);
    for (const good of ['Telegram', 'e-poçt', 'по e-mail', 'what applies'])
      expect(WHATSAPP.test(good), good).toBe(false);
    for (const locale of LOCALES) {
      expect(WHATSAPP.test(MOCKUP_PAY[locale].conciergeDesc), `${locale} mockup concierge`).toBe(true);
      expect(WHATSAPP.test(MOCKUP_PAY[locale].pulseSavedIssue), `${locale} mockup pulse line`).toBe(true);
      // every replaced slot is replaced in every locale
      expect(Object.keys(PAY_FOUNDER_LINES[locale]).sort()).toEqual(['conciergeDesc', 'pulseSavedIssue']);
    }
  });
});

describe('pay. island twins (ENG-T8 M-A item 1: pay/ imports nothing from the rest of the site)', () => {
  it('pay/site.ts holds the site support address, wordmark path and page paths exactly', () => {
    expect(PAY_SUPPORT_EMAIL).toBe(SUPPORT_EMAIL);
    expect(PAY_WORDMARK).toBe(WORDMARK_PATH);
    for (const locale of UI_LOCALES)
      for (const page of ['home', 'terms', 'privacy', 'refundPolicy'] as const)
        expect(sitePath(locale, page), `${locale} ${page}`).toBe(localePath(locale, page));
  });
});
