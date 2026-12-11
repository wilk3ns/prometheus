import { domainToASCII } from 'node:url';
import type { STEP_UP_ACTIONS } from '@prometheus/contracts';
import {
  matchAllowlistEntry,
  validateAllowlistHost,
  type AllowlistHostRefusal,
  type AllowlistMatchEntry,
} from '@prometheus/kernel';
import type { z } from 'zod';

/**
 * The ops-api's FAST reject of the crawler controls (COMM-ARCH-T6-OPTION-B section 3.2, 422 before a challenge is stored or consumed). The wiki-curator
 * runs the SAME checks again before it writes anything (a compromised ops-api cannot skip them), so this module is pure and shared by both through the kernel's
 * `validateAllowlistHost` and `matchAllowlistEntry`.
 */
export interface CrawlerPolicyEnv {
  /** Our own public domain: it, and anything under it, can never be allow-listed. */
  readonly publicBaseDomain: string;
  /** Exact fixture hostnames (`LOCAL_FIXTURE_HOSTS`): non-empty only in the local profile with `ALLOW_LOCAL_FIXTURE_HOSTS=true`. */
  readonly fixtureHosts: readonly string[];
}

export type AllowlistUpsert = z.output<(typeof STEP_UP_ACTIONS)['WIKI_ALLOWLIST_UPSERT']['payload']>;
export type CrawlTargetUpsert = z.output<(typeof STEP_UP_ACTIONS)['WIKI_CRAWL_TARGET_UPSERT']['payload']>;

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

/** An allow-list entry as the policy reads it (the ops-api loads it from `wiki.official_domain_allowlist`). */
export interface PolicyAllowlistEntry extends AllowlistMatchEntry {
  readonly default_fetch_mode: 'HTTP_FIRST' | 'JS_CATALOG';
}

export function checkAllowlistUpsert(
  p: Pick<AllowlistUpsert, 'host'>,
  env: CrawlerPolicyEnv,
): CrawlerVerdict {
  const verdict = validateAllowlistHost(p.host, {
    publicBaseDomain: env.publicBaseDomain,
    fixtureHosts: env.fixtureHosts,
  });
  return verdict.ok ? { ok: true } : { ok: false, code: verdict.code };
}

/** The JS-rendered catalogue crawl is the expensive one: depth and pages are capped for any seed whose host is a JS_CATALOG host. */
export const JS_CATALOG_MAX_DEPTH = 2;
export const JS_CATALOG_MAX_PAGES = 25;

export function checkCrawlTargetSeeds(
  p: Pick<CrawlTargetUpsert, 'seed_urls' | 'max_depth' | 'max_pages'>,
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
