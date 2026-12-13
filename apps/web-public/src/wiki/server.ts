import { createWikiApi, type WikiApi } from './api';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * `WIKI_API_ORIGIN` from the SSR process's environment, read at RUNTIME (a bare http(s) origin; no secret). Not `astro:env`: its
 * runtime-read kind is the `secret` one, and its virtual module is invisible to the dependency rules. This module only ever runs in the
 * Node server (the wiki pages are server-rendered; no client bundle imports it).
 *
 * R3b cycle 2 MED-1: there is NO default. An unset (or empty) variable never falls back to the site's own public origin, so a dev server,
 * a preview, a stray spec or a deploy that forgot the variable can never send a request to production: the wiki fails closed instead.
 */
export function upstreamFromEnv(env: Env | undefined): string | undefined {
  const value = env?.['WIKI_API_ORIGIN'];
  return value === undefined || value === '' ? undefined : value;
}

/** A reserved `.invalid` origin (RFC 6761) paired with a fetch that never runs: the shape of an API whose every call is unavailable. */
const UNCONFIGURED_ORIGIN = 'http://wiki-api-not-configured.invalid';

/**
 * The API of an SSR process without `WIKI_API_ORIGIN`: every call rejects before any network I/O, which the pages turn into the
 * uniform 503 (`WikiUnavailable`). `log` is told once per process.
 */
export function unconfiguredWikiApi(log: (line: string) => void): WikiApi {
  let told = false;
  return createWikiApi({
    origin: UNCONFIGURED_ORIGIN,
    fetch: () => {
      if (!told) {
        told = true;
        log('[wiki] WIKI_API_ORIGIN is not set: every wiki route answers 503 (no upstream request is made)');
      }
      return Promise.reject(new Error('WIKI_API_ORIGIN is not set'));
    },
  });
}

export function createServerWikiApi(env: Env | undefined, log: (line: string) => void): WikiApi {
  const origin = upstreamFromEnv(env);
  return origin === undefined ? unconfiguredWikiApi(log) : createWikiApi({ origin });
}

let api: WikiApi | undefined;

/** The one API client of the SSR process (its in-process cache is per process). */
export function wikiApi(): WikiApi {
  api ??= createServerWikiApi((globalThis as { process?: { env?: Env } }).process?.env, (line) =>
    console.error(line),
  );
  return api;
}
