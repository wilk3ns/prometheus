import { clientIpFrom, createWikiApi, type WikiApi, type WikiReader } from './api';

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

/**
 * R1 MED-3: `CLIENT_IP_HEADER` is the SAME variable core reads (packages/config core.ts): the header the edge writes the visitor's address
 * into. The SSR reads the address from that header only (never from `X-Forwarded-For` or the socket) and forwards it in the same header,
 * so core throttles the visitor, not the SSR process. Unset: nothing is forwarded.
 */
export function clientIpHeaderFromEnv(env: Env | undefined): string | undefined {
  const value = env?.['CLIENT_IP_HEADER']?.toLowerCase();
  return value !== undefined && /^[a-z0-9-]+$/.test(value) ? value : undefined;
}

export function createServerWikiApi(env: Env | undefined, log: (line: string) => void): WikiApi {
  const origin = upstreamFromEnv(env);
  if (origin === undefined) return unconfiguredWikiApi(log);
  const clientIpHeader = clientIpHeaderFromEnv(env);
  return createWikiApi(clientIpHeader === undefined ? { origin } : { origin, clientIpHeader });
}

let api: WikiApi | undefined;

const processEnv = (): Env | undefined => (globalThis as { process?: { env?: Env } }).process?.env;

/** The SSR process's API reader for one page request (one in-process cache per process; the visitor's address forwarded). */
export function wikiApi(request: Request): WikiReader {
  api ??= createServerWikiApi(processEnv(), (line) => console.error(line));
  return api.forClient(clientIpFrom(request.headers, clientIpHeaderFromEnv(processEnv())));
}
