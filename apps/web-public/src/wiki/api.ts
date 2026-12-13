import { apiPath, type ApiPath } from '@prometheus/api-client';
import {
  decodeCountries,
  decodeProgram,
  decodeUniversities,
  decodeUniversity,
  type CountrySummary,
  type ProgramDetail,
  type UniversityDetail,
  type UniversitySummary,
} from './decode';

/**
 * The SSR side of the public Wiki (T7 M-A2, ADR-S-T7-03/10). Server-only: the wiki pages call it from their frontmatter; no browser ever
 * talks to the API for wiki content.
 *
 *  - Upstream: `WIKI_API_ORIGIN` (runtime env of the SSR process, `astro:env/server`; a bare http(s) origin, no secret) or, by default,
 *    the site's own origin, so the request goes through the edge's apex allow-list (`/api/v1/wiki/*`) exactly as a browser's would.
 *  - Cache: the API answers `Cache-Control: public, max-age=300, stale-while-revalidate=600`. Each successful response is kept in
 *    process for its `max-age` (bounded entries; concurrent requests for one path share one fetch), and the page that used it is
 *    served with the smallest `max-age` / `stale-while-revalidate` of its upstream responses (`CacheHint`).
 *  - 404 from the API (unknown, not ACTIVE or QUARANTINED: the API does not distinguish) is `NotFound`; any other status, a timeout or
 *    a body that does not decode is `WikiUnavailable` (the page answers 503, never stale invented content). A 404 is never cached here.
 */
export class NotFound extends Error {
  constructor() {
    super('not found');
    this.name = 'NotFound';
  }
}

export class WikiUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WikiUnavailable';
  }
}

export interface CacheHint {
  readonly maxAge: number;
  readonly staleWhileRevalidate: number;
}

export const NO_CACHE: CacheHint = { maxAge: 0, staleWhileRevalidate: 0 };

/** The shortest-lived of two hints (a page is as fresh as its stalest input allows). */
export const minHint = (a: CacheHint, b: CacheHint): CacheHint => ({
  maxAge: Math.min(a.maxAge, b.maxAge),
  staleWhileRevalidate: Math.min(a.staleWhileRevalidate, b.staleWhileRevalidate),
});

export function parseCacheControl(header: string | null): CacheHint {
  if (header === null) return NO_CACHE;
  const directives = header
    .toLowerCase()
    .split(',')
    .map((d) => d.trim());
  if (directives.some((d) => d === 'no-store' || d === 'private' || d === 'no-cache')) return NO_CACHE;
  const seconds = (name: string): number => {
    const d = directives.find((x) => x.startsWith(`${name}=`));
    const n = d === undefined ? NaN : Number(d.slice(name.length + 1));
    // a day at most: a wrong upstream header can never pin a page for longer
    return Number.isSafeInteger(n) && n >= 0 ? Math.min(n, 86_400) : 0;
  };
  return { maxAge: seconds('max-age'), staleWhileRevalidate: seconds('stale-while-revalidate') };
}

export const cacheControlOf = (hint: CacheHint): string =>
  hint.maxAge > 0
    ? `public, max-age=${String(hint.maxAge)}, stale-while-revalidate=${String(hint.staleWhileRevalidate)}`
    : 'no-store';

interface Fetched {
  readonly body: unknown;
  readonly hint: CacheHint;
}

const TIMEOUT_MS = 8_000;
const MAX_ENTRIES = 512;
const MAX_UNIVERSITY_PAGES = 50;
const PAGE_SIZE = 100;

export interface WikiApiOptions {
  /** A bare http(s) origin (`https://prometheusedu.eu`, `http://127.0.0.1:8787`). */
  readonly origin: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export function assertOrigin(origin: string): string {
  if (!/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(origin))
    throw new Error(`WIKI_API_ORIGIN must be a bare http(s) origin, got ${origin}`);
  return origin;
}

/** A slug or key the API could name (its own `SLUG_OR_KEY`): anything else is a 404 without a request. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export function createWikiApi(options: WikiApiOptions) {
  const origin = assertOrigin(options.origin);
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; value: Fetched }>();
  const inflight = new Map<string, Promise<Fetched>>();

  async function load(path: ApiPath): Promise<Fetched> {
    const hit = cache.get(path);
    if (hit !== undefined && hit.expires > now()) return hit.value;
    const pending = inflight.get(path);
    if (pending !== undefined) return pending;
    const request = (async (): Promise<Fetched> => {
      let response: Response;
      try {
        response = await doFetch(new URL(path, origin), {
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (cause) {
        throw new WikiUnavailable(`GET ${path}: no response`, { cause });
      }
      if (response.status === 404) {
        await response.body?.cancel();
        throw new NotFound();
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new WikiUnavailable(`GET ${path}: HTTP ${String(response.status)}`);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (cause) {
        throw new WikiUnavailable(`GET ${path}: body is not JSON`, { cause });
      }
      const value = { body, hint: parseCacheControl(response.headers.get('cache-control')) };
      if (value.hint.maxAge > 0) {
        if (cache.size >= MAX_ENTRIES) {
          for (const [key, entry] of cache) if (entry.expires <= now()) cache.delete(key);
          // still full: drop the oldest insertion
          if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value ?? '');
        }
        cache.set(path, { expires: now() + value.hint.maxAge * 1000, value });
      }
      return value;
    })();
    inflight.set(path, request);
    try {
      return await request;
    } finally {
      inflight.delete(path);
    }
  }

  /**
   * Decodes or turns a shape failure into `WikiUnavailable` (a broken upstream is not a 404). A list route always exists, so a 404 from
   * one means a wrong upstream (`WIKI_API_ORIGIN`), never a missing page: it is `WikiUnavailable` too.
   */
  async function decoded<T>(
    path: ApiPath,
    decode: (body: unknown) => T,
    kind: 'list' | 'node' = 'node',
  ): Promise<[T, CacheHint]> {
    let fetched: Fetched;
    try {
      fetched = await load(path);
    } catch (error) {
      if (kind === 'list' && error instanceof NotFound)
        throw new WikiUnavailable(`GET ${path}: 404 from a list route`, { cause: error });
      throw error;
    }
    const { body, hint } = fetched;
    try {
      return [decode(body), hint];
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'UpstreamShapeError')
        throw new WikiUnavailable(cause.message, { cause });
      throw cause;
    }
  }

  /** The segment rule first (a 404 without a request), then `apiPath` encodes it (ADR-S-T7-10). */
  const segment = (value: string): string => {
    if (!SEGMENT.test(value)) throw new NotFound();
    return value;
  };

  /** One page of the university list; the query order is the API's own (limit, country, after). */
  const universitiesPage = (country: string | undefined, after: string | undefined): ApiPath =>
    country === undefined
      ? after === undefined
        ? apiPath`/api/v1/wiki/universities?limit=${PAGE_SIZE}`
        : apiPath`/api/v1/wiki/universities?limit=${PAGE_SIZE}&after=${after}`
      : after === undefined
        ? apiPath`/api/v1/wiki/universities?limit=${PAGE_SIZE}&country=${country}`
        : apiPath`/api/v1/wiki/universities?limit=${PAGE_SIZE}&country=${country}&after=${after}`;

  return {
    countries: () => decoded(apiPath`/api/v1/wiki/countries`, decodeCountries, 'list'),

    /** Every servable university (all pages of the cursor), optionally of one destination country. */
    async universities(country?: string): Promise<[UniversitySummary[], CacheHint]> {
      const all: UniversitySummary[] = [];
      let hint: CacheHint = { maxAge: 86_400, staleWhileRevalidate: 86_400 };
      let after: string | undefined;
      for (let page = 0; page < MAX_UNIVERSITY_PAGES; page++) {
        const [result, pageHint] = await decoded(
          universitiesPage(country, after),
          decodeUniversities,
          'list',
        );
        all.push(...result.universities);
        hint = minHint(hint, pageHint);
        if (result.nextAfter === undefined) return [all, hint];
        after = result.nextAfter;
      }
      throw new WikiUnavailable(`universities: more than ${String(MAX_UNIVERSITY_PAGES)} pages`);
    },

    // async, so a slug that fails the segment rule rejects like any other 404 instead of throwing synchronously
    university: async (slug: string): Promise<[UniversityDetail, CacheHint]> =>
      decoded(apiPath`/api/v1/wiki/universities/${segment(slug)}`, decodeUniversity),

    program: async (slug: string): Promise<[ProgramDetail, CacheHint]> =>
      decoded(apiPath`/api/v1/wiki/programs/${segment(slug)}`, decodeProgram),
  };
}

export type WikiApi = ReturnType<typeof createWikiApi>;

export type { CountrySummary };
