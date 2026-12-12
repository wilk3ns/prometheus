import { domainToASCII } from 'node:url';
import { matchAllowlistEntry, type AllowlistMatchEntry } from './allowlist-match.js';
import { validateAllowlistHost, type AllowlistHostRefusal } from './allowlist-host.js';

/**
 * The policy of the crawler controls (COMM-ARCH-T6-OPTION-B section 3.2): which hosts may be allow-listed and which seed URLs a crawl target may carry. Pure and
 * shared: the ops-api runs it as a FAST 422 before a challenge is stored or consumed, and the wiki-curator runs the SAME code again before it writes anything (a
 * compromised ops-api cannot skip or widen it).
 */
export interface CrawlerPolicyEnv {
  /** Our own public domain: it, and anything under it, can never be allow-listed. */
  readonly publicBaseDomain: string;
  /** Exact fixture hostnames (`LOCAL_FIXTURE_HOSTS`): non-empty only in the local profile with `ALLOW_LOCAL_FIXTURE_HOSTS=true`. */
  readonly fixtureHosts: readonly string[];
}

export type CrawlerRefusal =
  | AllowlistHostRefusal
  | 'SEED_URL_UNPARSEABLE'
  | 'SEED_URL_SCHEME'
  | 'SEED_URL_PORT'
  | 'SEED_URL_USERINFO'
  | 'SEED_URL_FRAGMENT'
  | 'SEED_HOST_NOT_ALLOWLISTED'
  | 'JS_CATALOG_CEILING';

export type CrawlerVerdict = { readonly ok: true } | { readonly ok: false; readonly code: CrawlerRefusal };

/** An allow-list entry as the policy reads it. */
export interface PolicyAllowlistEntry extends AllowlistMatchEntry {
  readonly default_fetch_mode: 'HTTP_FIRST' | 'JS_CATALOG';
}

/**
 * `hostIsListed`: the host is already a row of the allow-list. DEACTIVATING such a row (`active: false`) is the kill path for a bad host, so it is checked for
 * syntax only: a later refresh of the Public Suffix List must never make a listed host impossible to switch off. Anything else gets the full host policy.
 */
export function checkAllowlistUpsert(
  p: { readonly host: string; readonly active?: boolean },
  env: CrawlerPolicyEnv,
  hostIsListed = false,
): CrawlerVerdict {
  const verdict = validateAllowlistHost(p.host, {
    publicBaseDomain: env.publicBaseDomain,
    fixtureHosts: env.fixtureHosts,
    syntaxOnly: p.active === false && hostIsListed,
  });
  return verdict.ok ? { ok: true } : { ok: false, code: verdict.code };
}

/** The JS-rendered catalogue crawl is the expensive one: depth and pages are capped for any seed whose host is a JS_CATALOG host. */
export const JS_CATALOG_MAX_DEPTH = 2;
export const JS_CATALOG_MAX_PAGES = 25;

export function checkCrawlTargetSeeds(
  p: {
    readonly seed_urls: readonly string[];
    readonly max_depth: number;
    readonly max_pages: number;
  },
  entries: readonly PolicyAllowlistEntry[],
  env: CrawlerPolicyEnv,
): CrawlerVerdict {
  const byHost = new Map(entries.map((e) => [e.host, e]));
  let usesJsCatalog = false;
  for (const raw of p.seed_urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, code: 'SEED_URL_UNPARSEABLE' };
    }
    const host = domainToASCII(url.hostname.replace(/\.$/, ''));
    const fixture = env.fixtureHosts.includes(host);
    // https only, on the default port, outside the local fixture exemption
    if (url.protocol !== 'https:' && !(fixture && url.protocol === 'http:'))
      return { ok: false, code: 'SEED_URL_SCHEME' };
    if (url.username !== '' || url.password !== '') return { ok: false, code: 'SEED_URL_USERINFO' };
    if (url.port !== '' && !fixture) return { ok: false, code: 'SEED_URL_PORT' };
    if (url.hash !== '' || raw.includes('#')) return { ok: false, code: 'SEED_URL_FRAGMENT' };
    const entry = host === '' ? undefined : matchAllowlistEntry(byHost, host);
    if (entry === undefined) return { ok: false, code: 'SEED_HOST_NOT_ALLOWLISTED' };
    if (entry.default_fetch_mode === 'JS_CATALOG') usesJsCatalog = true;
  }
  if (usesJsCatalog && (p.max_depth > JS_CATALOG_MAX_DEPTH || p.max_pages > JS_CATALOG_MAX_PAGES))
    return { ok: false, code: 'JS_CATALOG_CEILING' };
  return { ok: true };
}
