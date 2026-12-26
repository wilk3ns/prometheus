import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  RUNTIME_GLOBAL,
  RuntimeConfigError,
  SITE_PLACEHOLDER,
  hasSitePlaceholder,
  originsFromSite,
  parseRuntimeConfig,
  readRuntimeConfig,
  renderRuntimeConfigScript,
  scriptLiteral,
  substituteSitePlaceholders,
  type RuntimeConfig,
} from '../src/index.js';

const LIVE = {
  v: 1,
  domain: 'prometheusedu.eu',
  origins: {
    site: 'https://prometheusedu.eu',
    app: 'https://app.prometheusedu.eu',
    pay: 'https://pay.prometheusedu.eu',
    ops: 'https://ops.prometheusedu.eu',
    blob: 'https://vault-blob.example.eu',
  },
  vendorMode: 'live',
  googleClientId: '1234-abc.apps.googleusercontent.com',
  appleClientId: 'eu.prometheusedu.web',
  turnstileSiteKey: '0x4AAAAAAAexample',
  stripePublishableKey: 'pk_live_51Abc',
  voice: true,
  telegramBot: 'PrometheusEduBot',
} as const;

const REHEARSAL = {
  ...LIVE,
  domain: 'prometheusedu.localhost',
  origins: {
    site: 'https://prometheusedu.localhost',
    app: 'https://app.prometheusedu.localhost',
    pay: 'https://pay.prometheusedu.localhost',
    ops: 'https://ops.prometheusedu.localhost',
    blob: 'https://blob.prometheusedu.localhost',
  },
  vendorMode: 'rehearsal',
  googleClientId: null,
  appleClientId: null,
  turnstileSiteKey: null,
  stripePublishableKey: null,
  voice: false,
  telegramBot: null,
} as const;

const with_ = (patch: Record<string, unknown>): Record<string, unknown> => ({ ...LIVE, ...patch });
const withOrigins = (patch: Record<string, unknown>): Record<string, unknown> => ({
  ...LIVE,
  origins: { ...LIVE.origins, ...patch },
});

/** Evaluates rendered bytes the way a browser runs the file: a classic script in a fresh global. */
function run(script: string): { readonly global: Record<string, unknown>; readonly value: unknown } {
  const global: Record<string, unknown> = {};
  global['globalThis'] = global;
  runInNewContext(script, global);
  return { global, value: global[RUNTIME_GLOBAL] };
}

const invalidField = (value: unknown): string | null => {
  try {
    parseRuntimeConfig(value);
    return 'VALID';
  } catch (error) {
    if (!(error instanceof RuntimeConfigError) || error.reason !== 'invalid') throw error;
    return error.field;
  }
};

describe('parseRuntimeConfig', () => {
  it('accepts a live and a rehearsal config and returns a deep-frozen copy', () => {
    const live = parseRuntimeConfig(LIVE);
    expect(live).toEqual(LIVE);
    expect(Object.isFrozen(live)).toBe(true);
    expect(Object.isFrozen(live.origins)).toBe(true);
    expect(parseRuntimeConfig(REHEARSAL)).toEqual(REHEARSAL);
  });

  it('accepts plain http only on a loopback name (the local edge and object store)', () => {
    const local = {
      ...LIVE,
      domain: 'prometheusedu.localhost',
      origins: {
        site: 'http://prometheusedu.localhost:7080',
        app: 'http://app.prometheusedu.localhost:7080',
        pay: 'http://pay.prometheusedu.localhost:7080',
        ops: 'http://ops.prometheusedu.localhost:7080',
        blob: 'http://localhost:9000',
      },
    };
    expect(invalidField(local)).toBe('VALID');
    expect(invalidField(withOrigins({ blob: 'http://vault-blob.example.eu' }))).toBe('origins.blob');
    expect(invalidField(withOrigins({ site: 'http://prometheusedu.eu' }))).toBe('origins.site');
  });

  it('refuses each malformed field by name, never by value', () => {
    const cases: readonly (readonly [Record<string, unknown>, string | null])[] = [
      [with_({ v: 2 }), 'v'],
      [with_({ domain: 'Prometheusedu.eu' }), 'domain'],
      [with_({ domain: 'prometheusedu.eu/' }), 'domain'],
      [withOrigins({ app: 'https://app.prometheusedu.eu/' }), 'origins.app'],
      [withOrigins({ app: 'https://app.evil.example' }), 'origins.app'],
      [withOrigins({ pay: 'https://app.prometheusedu.eu' }), 'origins.pay'],
      [withOrigins({ ops: 'https://ops.prometheusedu.eu:0' }), 'origins.ops'],
      [withOrigins({ site: 'https://user@prometheusedu.eu' }), 'origins.site'],
      [withOrigins({ blob: 'javascript:alert(1)' }), 'origins.blob'],
      [with_({ vendorMode: 'LIVE' }), 'vendorMode'],
      [with_({ googleClientId: '' }), 'googleClientId'],
      [with_({ appleClientId: 'a"b' }), 'appleClientId'],
      [with_({ stripePublishableKey: 'sk_live_51Abc' }), 'stripePublishableKey'],
      [with_({ stripePublishableKey: 'pk_test_' }), 'stripePublishableKey'],
      [with_({ voice: 'true' }), 'voice'],
      [with_({ telegramBot: '@PrometheusEduBot' }), 'telegramBot'],
      [with_({ telegramBot: 'PrometheusEdu' }), 'telegramBot'],
      // A1 H-1: Turnstile is off only in rehearsal
      [with_({ turnstileSiteKey: null }), 'turnstileSiteKey'],
      // exact key sets: a stray (or secret) field is invalid, a missing one too
      [with_({ stripeSecretKey: 'sk_live_x' }), 'stripeSecretKey'],
      [withOrigins({ api: 'https://api.prometheusedu.eu' }), 'origins.api'],
      [Object.fromEntries(Object.entries(LIVE).filter(([k]) => k !== 'voice')), 'voice'],
    ];
    for (const [value, field] of cases) expect(invalidField(value), JSON.stringify(value)).toBe(field);
  });

  it('refuses anything that is not a plain object', () => {
    for (const value of [null, undefined, 'x', 1, [], new Date(), Object.create({ v: 1 })])
      expect(invalidField(value)).toBeNull();
  });
});

describe('readRuntimeConfig', () => {
  it('reads the global the file assigned; a page without the file is `missing`', () => {
    expect(readRuntimeConfig({ [RUNTIME_GLOBAL]: LIVE })).toEqual(LIVE);
    expect(() => readRuntimeConfig({})).toThrow(
      expect.objectContaining({ name: 'RuntimeConfigError', reason: 'missing' }),
    );
    expect(() => readRuntimeConfig({ [RUNTIME_GLOBAL]: { v: 1 } })).toThrow(
      expect.objectContaining({ reason: 'invalid' }),
    );
  });
});

describe('renderRuntimeConfigScript', () => {
  it('is one frozen assignment that evaluates back to exactly the values', () => {
    for (const values of [LIVE, REHEARSAL]) {
      const script = renderRuntimeConfigScript(values);
      expect(script.trimEnd().split('\n')).toHaveLength(1);
      expect(script.startsWith(`globalThis.${RUNTIME_GLOBAL}=Object.freeze({`)).toBe(true);
      const { value } = run(script);
      expect(JSON.parse(JSON.stringify(value))).toEqual(values);
      expect(Object.isFrozen(value)).toBe(true);
      expect(Object.isFrozen((value as RuntimeConfig).origins)).toBe(true);
      // what the browser app then reads is the same config
      expect(readRuntimeConfig(run(script).global)).toEqual(values);
    }
  });

  it('refuses values the apps would refuse (no file is ever rendered from a bad env)', () => {
    expect(() => renderRuntimeConfigScript(with_({ turnstileSiteKey: null }))).toThrow(RuntimeConfigError);
    expect(() => renderRuntimeConfigScript(with_({ googleClientId: '</script><script>alert(1)//' }))).toThrow(
      RuntimeConfigError,
    );
  });

  it('serialises hostile strings so they can neither end the script, open a comment nor break a line', () => {
    const hostile = [
      '</script><script>alert(1)</script>',
      '<!--',
      '"; alert(1); "',
      "'; alert(1); '",
      '\u2028alert(1)\u2029',
      '\\"); alert(1); //',
      '`${alert(1)}`',
      '&lt;&#x3C;',
    ];
    const literal = scriptLiteral({ hostile });
    expect(literal).not.toMatch(/[<>&\u2028\u2029]/);
    expect(literal.toLowerCase()).not.toContain('</script');
    // it is data: evaluating it yields exactly the strings, and nothing else runs
    const global: Record<string, unknown> = { alert: () => (global['fired'] = true) };
    runInNewContext(`globalThis.out = ${literal};`, global);
    expect(global['out']).toEqual({ hostile });
    expect(global['fired']).toBeUndefined();
  });
});

describe('site placeholders (web-public prerender, substituted by the edge)', () => {
  const html = [
    `<link rel="canonical" href="${SITE_PLACEHOLDER.site}/az/">`,
    `<link rel="alternate" hreflang="x-default" href="${SITE_PLACEHOLDER.site}/az/">`,
    `<a href="${SITE_PLACEHOLDER.app}/start?lang=az">`,
    `<a href="${SITE_PLACEHOLDER.pay}/p/">`,
    `<loc>${SITE_PLACEHOLDER.site}/ru/terms/</loc>`,
    // not placeholders: a longer host, a port, another scheme
    'https://site.invalidx/ https://site.invalid:8443/ http://site.invalid/',
  ].join('\n');

  it('replaces each placeholder origin with the deployment origin, nothing else', () => {
    const live = parseRuntimeConfig(LIVE);
    const out = substituteSitePlaceholders(html, live.origins);
    expect(out).toContain('href="https://prometheusedu.eu/az/"');
    expect(out).toContain('href="https://app.prometheusedu.eu/start?lang=az"');
    expect(out).toContain('href="https://pay.prometheusedu.eu/p/"');
    expect(out).toContain('<loc>https://prometheusedu.eu/ru/terms/</loc>');
    expect(out.split('\n').at(-1)).toBe(
      'https://site.invalidx/ https://site.invalid:8443/ http://site.invalid/',
    );
    // a local edge origin with a port substitutes the same way
    const local = parseRuntimeConfig({
      ...LIVE,
      domain: 'prometheusedu.localhost',
      origins: {
        site: 'http://prometheusedu.localhost:7080',
        app: 'http://app.prometheusedu.localhost:7080',
        pay: 'http://pay.prometheusedu.localhost:7080',
        ops: 'http://ops.prometheusedu.localhost:7080',
        blob: 'http://localhost:9000',
      },
    });
    expect(substituteSitePlaceholders(html, local.origins)).toContain(
      'href="http://app.prometheusedu.localhost:7080/start?lang=az"',
    );
  });

  it('the zero-placeholder check sees what is left', () => {
    const out = substituteSitePlaceholders(html.split('\n').slice(0, 5).join('\n'), LIVE.origins);
    expect(hasSitePlaceholder(out)).toBe(false);
    expect(hasSitePlaceholder(html)).toBe(true);
  });

  it('refuses origins that are not the 4-origin layout, or could write markup', () => {
    for (const origins of [
      { ...LIVE.origins, site: 'https://x"><script>' },
      { ...LIVE.origins, app: 'https://app.evil.example' },
      { ...LIVE.origins, pay: 'http://pay.prometheusedu.eu' },
    ])
      expect(() => substituteSitePlaceholders(html, origins)).toThrow(RuntimeConfigError);
  });

  it('derives the layout from the apex alone (the SSR wiki), keeping scheme and port', () => {
    expect(originsFromSite('https://prometheusedu.eu')).toEqual({
      site: 'https://prometheusedu.eu',
      app: 'https://app.prometheusedu.eu',
      pay: 'https://pay.prometheusedu.eu',
      ops: 'https://ops.prometheusedu.eu',
    });
    expect(originsFromSite('http://prometheusedu.localhost:7080').app).toBe(
      'http://app.prometheusedu.localhost:7080',
    );
    for (const bad of ['', 'https://prometheusedu.eu/', 'http://prometheusedu.eu', 'ftp://x.eu'])
      expect(() => originsFromSite(bad), bad).toThrow(RuntimeConfigError);
  });
});

describe('REHEARSAL banner colours', () => {
  it('every colour it names is a brand token value', () => {
    const tokens = readFileSync(new URL('../../ui-tokens/src/vendor/tokens.css', import.meta.url), 'utf8');
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    const used = [...source.matchAll(/var\((--color-[a-z0-9-]+),\s*(#[0-9A-Fa-f]{6})\)/g)];
    expect(used.length).toBeGreaterThan(0);
    for (const [, name, hex] of used)
      expect(tokens, `${String(name)} ${String(hex)}`).toMatch(
        new RegExp(`${String(name)}:\\s*${String(hex)}`, 'i'),
      );
    expect(source).not.toMatch(/#[0-9A-Fa-f]{3,8}\b(?!\))/);
  });
});

describe('dev/runtime-config.js (the dev servers own file)', () => {
  it('runs as a classic script and yields a valid config', () => {
    const script = readFileSync(new URL('../dev/runtime-config.js', import.meta.url), 'utf8');
    const { global, value } = run(script);
    expect(Object.isFrozen(value)).toBe(true);
    expect(readRuntimeConfig(global).vendorMode).toBe('live');
  });
});
