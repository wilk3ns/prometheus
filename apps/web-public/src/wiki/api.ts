import { apiPath, type ApiPath } from '@prometheus/api-client';
import {
  decodeCountries,
  decodeProgram,
  decodeProgramIndex,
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
 *  - Upstream: `WIKI_API_ORIGIN` (runtime env of the SSR process; a bare http(s) origin, no secret). There is no default (server.ts:
 *    without it the wiki fails closed, R3b c2 MED-1).
 *  - Visitor address (R1 MED-3, core throttles anonymous wiki reads per address): when `clientIpHeader` is configured (the SAME header
 *    name as core's `CLIENT_IP_HEADER`, which the edge sets), the per-request API (`forClient`) forwards the visitor address the edge put
 *    in that header, and nothing else; without it core sees only the SSR process. A 429 is `WikiThrottled` (a `WikiUnavailable`: the page
 *    answers 503 with the upstream's `Retry-After`).
 *  - Times: every `*_at` is a UTC instant (contracts `public-wiki`); the pages convert it to the destination's zone and print that zone.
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

/** core answered 429 for this visitor's address: the page is a 503 with the upstream's `Retry-After` (seconds). */
export class WikiThrottled extends WikiUnavailable {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
    this.name = 'WikiThrottled';
  }
}

/** The `Retry-After` a 503 page sends: the upstream's on a 429, else 60 s. */
export const retryAfterOf = (error: WikiUnavailable): number =>
  error instanceof WikiThrottled ? error.retryAfterSeconds : 60;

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
const MAX_INDEX_PAGES = 50;
const INDEX_PAGE_SIZE = 1000;
/** An IPv4 / IPv6 literal as an edge writes it (no ports, no names): anything else is not forwarded. */
const IP_LITERAL = /^[0-9A-Fa-f:.]{2,45}$/;

/** The visitor address the edge put in `header` (the last value of a list, as core reads it), or undefined. */
export function clientIpFrom(headers: Pick<Headers, 'get'>, header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const value = headers.get(header)?.split(',').at(-1)?.trim();
  return value !== undefined && IP_LITERAL.test(value) ? value : undefined;
}

export interface WikiApiOptions {
  /** A bare http(s) origin (`https://prometheusedu.eu`, `http://127.0.0.1:8787`). */
  readonly origin: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** core's `CLIENT_IP_HEADER` (lower-case header name): the per-request API forwards the visitor address in it. */
  readonly clientIpHeader?: string;
}

/** One programme of the sitemap index (`GET /api/v1/wiki/program-index`). */
export interface ProgramIndexEntry {
  readonly slug: string;
  readonly universitySlug: string;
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

  const forwardHeader =
    options.clientIpHeader !== undefined && /^[a-z0-9-]+$/.test(options.clientIpHeader)
      ? options.clientIpHeader
      : undefined;

  async function load(path: ApiPath, clientIp: string | undefined): Promise<Fetched> {
    const hit = cache.get(path);
    if (hit !== undefined && hit.expires > now()) return hit.value;
    const pending = inflight.get(path);
    if (pending !== undefined) return pending;
    const request = (async (): Promise<Fetched> => {
      let response: Response;
      try {
        response = await doFetch(new URL(path, origin), {
          headers: {
            accept: 'application/json',
            ...(forwardHeader !== undefined && clientIp !== undefined ? { [forwardHeader]: clientIp } : {}),
          },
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
      if (response.status === 429) {
        await response.body?.cancel();
        const retry = Number(response.headers.get('retry-after'));
        throw new WikiThrottled(
          `GET ${path}: HTTP 429`,
          Number.isSafeInteger(retry) && retry > 0 ? Math.min(retry, 3600) : 60,
        );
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
    clientIp: string | undefined,
    path: ApiPath,
    decode: (body: unknown) => T,
    kind: 'list' | 'node' = 'node',
  ): Promise<[T, CacheHint]> {
    let fetched: Fetched;
    try {
      fetched = await load(path, clientIp);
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

  const programIndexPage = (after: string | undefined): ApiPath =>
    after === undefined
      ? apiPath`/api/v1/wiki/program-index?limit=${INDEX_PAGE_SIZE}`
      : apiPath`/api/v1/wiki/program-index?limit=${INDEX_PAGE_SIZE}&after=${after}`;

  /** The API methods, forwarding `clientIp` (when configured) on every upstream request they make. */
  const methods = (clientIp: string | undefined) => ({
    countries: () => decoded(clientIp, apiPath`/api/v1/wiki/countries`, decodeCountries, 'list'),

    /** Every servable university (all pages of the cursor), optionally of one destination country. */
    async universities(country?: string): Promise<[UniversitySummary[], CacheHint]> {
      const all: UniversitySummary[] = [];
      let hint: CacheHint = { maxAge: 86_400, staleWhileRevalidate: 86_400 };
      let after: string | undefined;
      for (let page = 0; page < MAX_UNIVERSITY_PAGES; page++) {
        const [result, pageHint] = await decoded(
          clientIp,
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

    /** Every servable programme with its university (all pages of the keyset), for the sitemaps (R1: one list, no detail fan-out). */
    async programIndex(): Promise<[ProgramIndexEntry[], CacheHint]> {
      const all: ProgramIndexEntry[] = [];
      let hint: CacheHint = { maxAge: 86_400, staleWhileRevalidate: 86_400 };
      let after: string | undefined;
      for (let page = 0; page < MAX_INDEX_PAGES; page++) {
        const [result, pageHint] = await decoded(
          clientIp,
          programIndexPage(after),
          decodeProgramIndex,
          'list',
        );
        all.push(...result.programs);
        hint = minHint(hint, pageHint);
        if (result.nextAfter === undefined) return [all, hint];
        after = result.nextAfter;
      }
      throw new WikiUnavailable(`program-index: more than ${String(MAX_INDEX_PAGES)} pages`);
    },

    // async, so a slug that fails the segment rule rejects like any other 404 instead of throwing synchronously
    university: async (slug: string): Promise<[UniversityDetail, CacheHint]> =>
      decoded(clientIp, apiPath`/api/v1/wiki/universities/${segment(slug)}`, decodeUniversity),

    program: async (slug: string): Promise<[ProgramDetail, CacheHint]> =>
      decoded(clientIp, apiPath`/api/v1/wiki/programs/${segment(slug)}`, decodeProgram),
  });

  return {
    ...methods(undefined),
    /** The same API (same cache) for one page request: forwards that visitor's address (`clientIpFrom`). */
    forClient: (clientIp: string | undefined) => methods(clientIp),
  };
}

export type WikiApi = ReturnType<typeof createWikiApi>;
/** What a page reads through: the API bound to one visitor (`WikiApi` itself is the reader without a forwarded address). */
export type WikiReader = ReturnType<WikiApi['forClient']>;

export type { CountrySummary };
