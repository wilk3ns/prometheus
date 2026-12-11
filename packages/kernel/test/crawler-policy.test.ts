import { describe, expect, it } from 'vitest';
import {
  checkAllowlistUpsert,
  checkCrawlTargetSeeds,
  JS_CATALOG_MAX_DEPTH,
  JS_CATALOG_MAX_PAGES,
  type CrawlerPolicyEnv,
  type PolicyAllowlistEntry,
} from '../src/index.js';

/**
 * [T6-M-C2b][option-B memo section 3.2][guardrails: SSRF / counselor-phishing guards] the one policy the ops-api's 422 and the wiki-curator's re-check share:
 * every refusal is paired with the control that shows the fixture is otherwise accepted.
 */
const env: CrawlerPolicyEnv = { publicBaseDomain: 'prometheusedu.eu', fixtureHosts: [] };
const fixtureEnv: CrawlerPolicyEnv = { ...env, fixtureHosts: ['localhost'] };

const entries: PolicyAllowlistEntry[] = [
  { host: 'pw.edu.pl', allow_subdomains: true, default_fetch_mode: 'HTTP_FIRST' },
  { host: 'irk.pw.edu.pl', allow_subdomains: false, default_fetch_mode: 'JS_CATALOG' },
  { host: 'off.edu.pl', allow_subdomains: true, active: false, default_fetch_mode: 'HTTP_FIRST' },
];
const target = (seed_urls: string[], max_depth = 1, max_pages = 10) => ({ seed_urls, max_depth, max_pages });

describe('[T6-M-C2b] checkAllowlistUpsert', () => {
  it.each([
    ['a shared hosting suffix', 'tenant.github.io', 'HOST_SHARED_HOSTING'],
    ['a bare public suffix', 'edu.pl', 'HOST_PUBLIC_SUFFIX'],
    ['our own domain', 'www.prometheusedu.eu', 'HOST_OWN_DOMAIN'],
    ['an IP literal', '203.0.113.9', 'HOST_IP_LITERAL'],
    ['a reserved name', 'db.internal', 'HOST_RESERVED_NAME'],
    ['localhost without the fixture exemption', 'localhost', 'HOST_SINGLE_LABEL'],
  ])('%s is refused with its code', (_name, host, code) => {
    expect(checkAllowlistUpsert({ host }, env)).toEqual({ ok: false, code });
  });

  it('[review C1 M-3] a LISTED host can be deactivated even when the host policy now refuses it; CONTROL: activating it, deactivating an UNLISTED one, and a malformed or non-normalised name are still refused', () => {
    for (const host of ['tenant.github.io', 'edu.pl', 'www.prometheusedu.eu']) {
      expect(checkAllowlistUpsert({ host, active: false }, env, true), host).toEqual({ ok: true });
      expect(checkAllowlistUpsert({ host, active: true }, env, true), host).toMatchObject({ ok: false });
      expect(checkAllowlistUpsert({ host, active: false }, env, false), host).toMatchObject({ ok: false });
    }
    expect(checkAllowlistUpsert({ host: 'Pw.Edu.Pl', active: false }, env, true)).toEqual({
      ok: false,
      code: 'HOST_NOT_NORMALISED',
    });
    expect(checkAllowlistUpsert({ host: '203.0.113.9', active: false }, env, true)).toEqual({
      ok: false,
      code: 'HOST_IP_LITERAL',
    });
    expect(checkAllowlistUpsert({ host: 'pw.edu.pl.', active: false }, env, true)).toEqual({
      ok: false,
      code: 'HOST_NOT_NORMALISED',
    });
  });

  it('CONTROL: a registrable official host is accepted, and localhost only as the configured fixture', () => {
    expect(checkAllowlistUpsert({ host: 'pw.edu.pl' }, env)).toEqual({ ok: true });
    expect(checkAllowlistUpsert({ host: 'localhost' }, fixtureEnv)).toEqual({ ok: true });
  });
});

describe('[T6-M-C2b] checkCrawlTargetSeeds', () => {
  it.each([
    ['an unlisted host', ['https://elsewhere.example.org/'], 'SEED_HOST_NOT_ALLOWLISTED'],
    ['a deactivated host', ['https://off.edu.pl/'], 'SEED_HOST_NOT_ALLOWLISTED'],
    ['plain http', ['http://pw.edu.pl/'], 'SEED_URL_SCHEME'],
    ['a port', ['https://pw.edu.pl:8443/'], 'SEED_URL_PORT'],
    ['userinfo', ['https://u:p@pw.edu.pl/'], 'SEED_URL_USERINFO'],
    ['a fragment', ['https://pw.edu.pl/a#b'], 'SEED_URL_FRAGMENT'],
    ['an unparseable URL', ['https://'], 'SEED_URL_UNPARSEABLE'],
  ])('%s is refused with its code', (_name, seeds, code) => {
    expect(checkCrawlTargetSeeds(target(seeds), entries, env)).toEqual({ ok: false, code });
  });

  it('a subdomain rides on an active wildcard parent; CONTROL: the same host is refused once its own entry is deactivated', () => {
    expect(checkCrawlTargetSeeds(target(['https://www.pw.edu.pl/a']), entries, env)).toEqual({ ok: true });
    const off = [
      ...entries,
      {
        host: 'www.pw.edu.pl',
        allow_subdomains: false,
        active: false,
        default_fetch_mode: 'HTTP_FIRST' as const,
      },
    ];
    expect(checkCrawlTargetSeeds(target(['https://www.pw.edu.pl/a']), off, env)).toEqual({
      ok: false,
      code: 'SEED_HOST_NOT_ALLOWLISTED',
    });
  });

  it('a JS_CATALOG seed caps depth and pages; CONTROL: exactly at the ceiling is accepted, an HTTP seed is not capped', () => {
    const js = ['https://irk.pw.edu.pl/'];
    expect(checkCrawlTargetSeeds(target(js, JS_CATALOG_MAX_DEPTH + 1), entries, env)).toEqual({
      ok: false,
      code: 'JS_CATALOG_CEILING',
    });
    expect(checkCrawlTargetSeeds(target(js, 1, JS_CATALOG_MAX_PAGES + 1), entries, env)).toEqual({
      ok: false,
      code: 'JS_CATALOG_CEILING',
    });
    expect(
      checkCrawlTargetSeeds(target(js, JS_CATALOG_MAX_DEPTH, JS_CATALOG_MAX_PAGES), entries, env),
    ).toEqual({ ok: true });
    expect(checkCrawlTargetSeeds(target(['https://pw.edu.pl/'], 3, 50), entries, env)).toEqual({ ok: true });
  });

  it('the local fixture host may be http on a port, only when it is the configured fixture', () => {
    const fixture: PolicyAllowlistEntry[] = [
      { host: 'localhost', allow_subdomains: false, default_fetch_mode: 'HTTP_FIRST' },
    ];
    const seeds = ['http://localhost:8088/hub'];
    expect(checkCrawlTargetSeeds(target(seeds), fixture, fixtureEnv)).toEqual({ ok: true });
    expect(checkCrawlTargetSeeds(target(seeds), fixture, env)).toEqual({
      ok: false,
      code: 'SEED_URL_SCHEME',
    });
  });
});
