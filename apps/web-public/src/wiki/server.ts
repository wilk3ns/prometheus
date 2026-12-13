import { createWikiApi, type WikiApi } from './api';

let api: WikiApi | undefined;

/**
 * `WIKI_API_ORIGIN` from the SSR process's environment, read at RUNTIME (a bare http(s) origin; no secret). Not `astro:env`: its
 * runtime-read kind is the `secret` one, and its virtual module is invisible to the dependency rules. This module only ever runs in the
 * Node server (the wiki pages are server-rendered; no client bundle imports it).
 */
function upstreamFromEnv(): string | undefined {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[
    'WIKI_API_ORIGIN'
  ];
  return value === undefined || value === '' ? undefined : value;
}

/**
 * The one API client of the SSR process (its in-process cache is per process). Without `WIKI_API_ORIGIN` the SSR calls its own public
 * origin (`site`), through the edge's apex allow-list, as a browser would.
 */
export function wikiApi(site: URL | undefined): WikiApi {
  api ??= createWikiApi({
    origin: upstreamFromEnv() ?? (site ?? new URL('https://prometheusedu.eu')).origin,
  });
  return api;
}
