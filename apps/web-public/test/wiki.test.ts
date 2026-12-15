import { describe, expect, it, vi } from 'vitest';
import {
  clientIpFrom,
  createWikiApi,
  NotFound,
  parseCacheControl,
  WikiThrottled,
  WikiUnavailable,
} from '../src/wiki/api.js';
import { WIKI } from '../src/wiki/copy.js';
import {
  decodeProgram,
  decodeUniversities,
  decodeUniversity,
  UpstreamShapeError,
} from '../src/wiki/decode.js';
import { citedFact, deadline, humanize, seasonLabel, sourcePath, sourceRows } from '../src/wiki/format.js';
import { load, respond } from '../src/wiki/page.js';
import { jsonLdText, urlset } from '../src/wiki/seo.js';
import { clientIpHeaderFromEnv, createServerWikiApi, upstreamFromEnv } from '../src/wiki/server.js';
import { sitemapPaths } from '../src/wiki/sitemap.js';
import { firstAttribute, inlineHashes, isJsonLd } from '../csp/inline-hashes.mjs';

// T7 M-A2: the SSR wiki's boundary (decode), its upstream client (api), the response it sets (page) and its SEO output (seo).

const program = (over: Record<string, unknown> = {}, season: Record<string, unknown> = {}) => ({
  key: 'polimi:msc-cse',
  slug: 'polimi-msc-cse',
  name_en: 'Computer Science and Engineering',
  name_local: null,
  degree_level: 'MASTER',
  instruction_language: 'en',
  duration_semesters: 4,
  ects_total: null,
  official_program_url: 'https://www.polimi.it/en/x',
  university: {
    key: 'polimi',
    slug: 'politecnico-di-milano',
    name_en: 'Politecnico di Milano',
    country_iso2: 'IT',
    city_name: 'Milan',
  },
  seasons: [
    {
      season: '2027-FALL',
      tuition_annual_eur: 3943,
      app_window_close_at: '2027-02-25T22:59:00.000Z',
      official_portal_fee_eur_cents: null,
      citations: [
        {
          field_path: 'tuition_annual_eur',
          source_url: 'https://www.polimi.it/en/fees',
          retrieved_at: '2026-11-26T16:18:00Z',
        },
        {
          field_path: 'app_window_close_at',
          source_url: 'javascript:alert(1)',
          retrieved_at: '2026-11-26T16:18:00Z',
        },
        { field_path: 'x', source_url: 'http://insecure.example/', retrieved_at: '2026-11-26T16:18:00Z' },
      ],
      ...season,
    },
  ],
  ...over,
});

describe('decode (the API response is untrusted input)', () => {
  it('a field the API does not send stays absent; nothing is defaulted', () => {
    const p = decodeProgram(program());
    expect(p.ectsTotal).toBeUndefined();
    expect(p.nameLocal).toBeUndefined();
    const s = p.seasons[0];
    expect(s?.portalFeeEurCents).toBeUndefined();
    expect(s?.docsDeadlineAt).toBeUndefined();
    expect(s?.english).toBeUndefined();
    expect(s?.entranceExams).toEqual([]);
  });

  it('only https citations without credentials survive', () => {
    const s = decodeProgram(program()).seasons[0];
    expect(s?.citations.map((c) => c.url)).toEqual(['https://www.polimi.it/en/fees']);
    expect(
      decodeProgram(program({ official_program_url: 'https://user:pw@evil.example/' })).officialProgramUrl,
    ).toBeUndefined();
  });

  it('a missing identity field is an upstream shape error, never a guess', () => {
    expect(() => decodeProgram(program({ slug: '../etc' }))).toThrow(UpstreamShapeError);
    expect(() => decodeProgram(program({ seasons: [] }))).toThrow(UpstreamShapeError);
    expect(() => decodeUniversity({ key: 'x', name_en: 'X', country_iso2: 'IT' })).toThrow(
      UpstreamShapeError,
    );
  });

  it('seasons are newest first', () => {
    const p = decodeProgram(
      program({ seasons: [{ season: '2027-FALL' }, { season: '2028-SPRING' }, { season: '2028-FALL' }] }),
    );
    expect(p.seasons.map((s) => s.season)).toEqual(['2028-FALL', '2028-SPRING', '2027-FALL']);
  });
});

describe('api (server-side upstream)', () => {
  const ok = (body: unknown, cc = 'public, max-age=300, stale-while-revalidate=600') =>
    new Response(JSON.stringify(body), {
      headers: { 'cache-control': cc, 'content-type': 'application/json' },
    });

  it('404 is NotFound; 5xx, timeouts and bad shapes are WikiUnavailable; a list 404 is a wrong upstream', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 404 }))
      .mockResolvedValueOnce(new Response('{}', { status: 502 }))
      .mockResolvedValueOnce(ok({ not: 'a program' }))
      .mockResolvedValueOnce(new Response('{}', { status: 404 }));
    const api = createWikiApi({ origin: 'http://127.0.0.1:1', fetch });
    await expect(api.program('a')).rejects.toBeInstanceOf(NotFound);
    await expect(api.program('b')).rejects.toBeInstanceOf(WikiUnavailable);
    await expect(api.program('c')).rejects.toBeInstanceOf(WikiUnavailable);
    await expect(api.countries()).rejects.toBeInstanceOf(WikiUnavailable);
  });

  it('a slug the API could not name is a 404 without a request', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const api = createWikiApi({ origin: 'http://127.0.0.1:1', fetch });
    for (const bad of ['', '../x', 'a b', 'a/b', '%2e', 'x'.repeat(101)])
      await expect(api.program(bad)).rejects.toBeInstanceOf(NotFound);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('caches a response for its max-age, shares one in-flight fetch, never caches no-store', async () => {
    let now = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(ok(program())));
    const api = createWikiApi({ origin: 'http://127.0.0.1:1', fetch, now: () => now });
    await Promise.all([api.program('polimi-msc-cse'), api.program('polimi-msc-cse')]);
    expect(fetch).toHaveBeenCalledTimes(1);
    now = 299_000;
    await api.program('polimi-msc-cse');
    expect(fetch).toHaveBeenCalledTimes(1);
    now = 301_000;
    const [, hint] = await api.program('polimi-msc-cse');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(hint).toEqual({ maxAge: 300, staleWhileRevalidate: 600 });
    expect(parseCacheControl('no-store')).toEqual({ maxAge: 0, staleWhileRevalidate: 0 });
    expect(parseCacheControl('public, max-age=999999')).toEqual({ maxAge: 86_400, staleWhileRevalidate: 0 });
  });

  it('refuses an upstream that is not a bare origin', () => {
    expect(() => createWikiApi({ origin: 'http://127.0.0.1:1/api' })).toThrow();
    expect(() => createWikiApi({ origin: 'javascript:x' })).toThrow();
  });
});

describe('page response', () => {
  it('ok, notFound and unavailable set their status and caching', async () => {
    const r = () => ({ status: 0 as number | undefined, headers: new Headers() });
    const okR = r();
    respond(
      okR,
      await load(() => Promise.resolve(['x', { maxAge: 300, staleWhileRevalidate: 600 }] as const)),
    );
    expect([okR.status, okR.headers.get('cache-control')]).toEqual([
      200,
      'public, max-age=300, stale-while-revalidate=600',
    ]);
    const nf = r();
    respond(nf, await load(() => Promise.reject(new NotFound())));
    expect([nf.status, nf.headers.get('cache-control')]).toEqual([404, 'public, max-age=60']);
    const un = r();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    respond(un, await load(() => Promise.reject(new WikiUnavailable('down'))));
    expect([un.status, un.headers.get('cache-control'), un.headers.get('retry-after')]).toEqual([
      503,
      'no-store',
      '60',
    ]);
  });
});

describe('seo', () => {
  it('JSON-LD text can never close its element or open a comment', () => {
    const text = jsonLdText({ name: '</script><script>alert(1)</script><!-- & \u2028' });
    expect(text).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(text)).toEqual({ name: '</script><script>alert(1)</script><!-- & \u2028' });
  });

  it('a sitemap entry names all three locales and x-default', () => {
    const xml = urlset([{ locale: 'ru', path: '/wiki/programs/a&b/' }], new URL('https://prometheusedu.eu'));
    expect(xml).toContain('<loc>https://prometheusedu.eu/ru/wiki/programs/a&amp;b/</loc>');
    expect(xml.match(/hreflang="(az|ru|en|x-default)"/g)).toHaveLength(4);
  });
});

describe('format', () => {
  it('a deadline is shown in the destination zone, with the zone', () => {
    expect(deadline('en', '2027-02-25T22:59:00.000Z', 'IT')).toEqual({
      date: '25 Feb 2027',
      time: expect.stringMatching(/^23:59 /) as string,
    });
    expect(deadline('en', '2027-07-15T21:59:00.000Z', 'PL').time).toMatch(/^23:59 /);
    expect(deadline('en', '2027-07-15T21:59:00.000Z', 'ZZ').time).toMatch(/^21:59 UTC$/);
  });

  it('maps citations to the fact they back and merges rows by URL', () => {
    expect(citedFact('tuition_annual_eur')).toBe('tuition');
    expect(citedFact('min_english_requirements_json')).toBe('english');
    expect(citedFact('program_requirements_json.excluded_calls')).toBe('other');
    const c = (fieldPath: string, retrievedAt: string) => ({
      fieldPath,
      url: 'https://a.eu/',
      host: 'a.eu',
      retrievedAt,
    });
    expect(
      sourceRows([
        {
          label: (x) => x.fieldPath,
          citations: [c('a', '2026-01-01T00:00:00Z'), c('b', '2026-02-01T00:00:00Z')],
        },
      ]),
    ).toEqual([
      { url: 'https://a.eu/', host: 'a.eu', labels: ['a', 'b'], retrievedAt: '2026-02-01T00:00:00Z' },
    ]);
    expect(humanize('DSU_LOMBARDIA')).toBe('DSU Lombardia');
    expect(sourcePath('https://a.pl/Cennik%20za%20zakwaterowanie.pdf')).toBe('/Cennik za zakwaterowanie.pdf');
    expect(sourcePath('https://a.pl/bad%E0%A4%A')).toBe('/bad%E0%A4%A');
    expect(seasonLabel(WIKI.ru, '2027-FALL')).toBe('осень 2027');
  });
});

describe('microcopy (ADR-S-T7-17 parity)', () => {
  const leaves = (value: unknown): unknown[] =>
    typeof value === 'object' && value !== null ? Object.values(value).flatMap(leaves) : [value];
  it('every locale has every key, none empty', () => {
    const shape = (v: unknown): unknown =>
      typeof v === 'object' && v !== null
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]))
        : typeof v;
    expect(shape(WIKI.az)).toEqual(shape(WIKI.en));
    expect(shape(WIKI.ru)).toEqual(shape(WIKI.en));
    for (const locale of ['az', 'ru', 'en'] as const)
      for (const leaf of leaves(WIKI[locale]))
        expect(typeof leaf === 'function' ? (leaf as (n: number) => string)(2) : leaf).toMatch(/\S/);
  });
});

describe('R3b cycle 2 (MED-1, NIT-A, NIT-E, NIT-F)', () => {
  it('MED-1: without WIKI_API_ORIGIN the wiki fails closed: no request, WikiUnavailable, one log line', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      for (const env of [
        undefined,
        {},
        { WIKI_API_ORIGIN: '' },
        { PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu' },
      ])
        expect(upstreamFromEnv(env)).toBeUndefined();
      const log = vi.fn();
      const api = createServerWikiApi({ PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu' }, log);
      await expect(api.countries()).rejects.toBeInstanceOf(WikiUnavailable);
      await expect(api.program('polimi-msc-cse')).rejects.toBeInstanceOf(WikiUnavailable);
      expect(spy).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]?.[0])).toContain('WIKI_API_ORIGIN is not set');
    } finally {
      spy.mockRestore();
    }
  });

  it('MED-1 failing control: with WIKI_API_ORIGIN set, the request goes to exactly that origin', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 404 }));
    try {
      const api = createServerWikiApi({ WIKI_API_ORIGIN: 'http://127.0.0.1:8787' }, vi.fn());
      await expect(api.program('polimi-msc-cse')).rejects.toBeInstanceOf(NotFound);
      const target = spy.mock.calls[0]?.[0];
      expect(target instanceof URL ? target.href : target).toBe(
        'http://127.0.0.1:8787/api/v1/wiki/programs/polimi-msc-cse',
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('NIT-A: the JSON-LD exemption reads the first real `type` attribute only', () => {
    const body = '{"@context":"https://schema.org"}';
    const hashedCount = (attrs: string): number =>
      inlineHashes(`<script${attrs}>${body}</script>`)['script-src'].length;
    expect(hashedCount(' type="application/ld+json"')).toBe(0);
    expect(hashedCount(" type='Application/LD+JSON '")).toBe(0);
    expect(hashedCount(' type=application/ld+json')).toBe(0);
    // negative controls: the type hidden in another attribute's value, a duplicate after a real type, other types, no type
    expect(hashedCount(' data-x=" type=application/ld+json "')).toBe(1);
    expect(hashedCount(' type="module" type="application/ld+json"')).toBe(1);
    expect(hashedCount(' type="application/json"')).toBe(1);
    expect(hashedCount(' type="module"')).toBe(1);
    expect(hashedCount('')).toBe(1);
    // `src` text inside another value does not make an inline script external
    expect(hashedCount(' data-x=" src=/a.js "')).toBe(1);
    expect(hashedCount(' src="/a.js"')).toBe(0);
    expect(firstAttribute(' a="1" b=2 c', 'c')).toBe('');
    expect(isJsonLd(' title="type=application/ld+json"')).toBe(false);
  });

  it('NIT-E / R1: the sitemap lists from the three list reads only; a programme whose university is not listed is dropped', async () => {
    const hint = { maxAge: 300, staleWhileRevalidate: 600 };
    const university = vi.fn();
    const api = {
      countries: () => Promise.resolve([[], hint]),
      universities: () => Promise.resolve([[{ slug: 'kept', countryIso2: 'IT' }], hint]),
      programIndex: () =>
        Promise.resolve([
          [
            { slug: 'kept-msc', universitySlug: 'kept' },
            { slug: 'orphan-msc', universitySlug: 'quarantined' },
          ],
          { maxAge: 60, staleWhileRevalidate: 600 },
        ]),
      university,
    } as unknown as Parameters<typeof sitemapPaths>[0];
    const { paths, hint: used } = await sitemapPaths(api);
    expect(paths).toEqual(['/wiki/', '/wiki/universities/kept/', '/wiki/programs/kept-msc/']);
    expect(university).not.toHaveBeenCalled();
    expect(used.maxAge).toBe(60);
  });

  it('R1: the programme index is paged by its keyset and malformed entries are dropped', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            programs: [
              {
                key: 'a:1',
                slug: 'a-1',
                university_key: 'a',
                university_slug: 'uni-a',
                verified_at: '2026-12-01T00:00:00Z',
              },
              {
                key: 'a:2',
                slug: '../x',
                university_key: 'a',
                university_slug: 'uni-a',
                verified_at: '2026-12-01T00:00:00Z',
              },
            ],
            next_after: 'a:2',
          }),
          { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ programs: [], next_after: null }), {
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' },
        }),
      );
    const api = createWikiApi({ origin: 'http://127.0.0.1:1', fetch });
    const [programs] = await api.programIndex();
    expect(programs).toEqual([{ slug: 'a-1', universitySlug: 'uni-a' }]);
    const urls = fetch.mock.calls.map(([target]) => (target instanceof URL ? target.href : target));
    expect(urls).toEqual([
      'http://127.0.0.1:1/api/v1/wiki/program-index?limit=1000',
      'http://127.0.0.1:1/api/v1/wiki/program-index?limit=1000&after=a%3A2',
    ]);
  });

  it('R1 MED-3: a 429 is WikiThrottled and the page answers 503 with the upstream Retry-After', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response('{}', { status: 429, headers: { 'retry-after': '17' } }));
    const api = createWikiApi({ origin: 'http://127.0.0.1:1', fetch });
    const error: unknown = await api.program('polimi-msc-cse').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WikiThrottled);
    expect(error).toBeInstanceOf(WikiUnavailable);
    const loaded = await load(() => api.program('polimi-msc-cse'));
    expect(loaded).toEqual({ kind: 'unavailable', retryAfterSeconds: 17 });
    const response = { status: undefined as number | undefined, headers: new Headers() };
    respond(response, loaded);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('17');
  });

  it("R1 MED-3: the visitor address is forwarded in core's CLIENT_IP_HEADER only, from that header only", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{}', { status: 404 }));
    const api = createWikiApi({ origin: 'http://127.0.0.1:1', fetch, clientIpHeader: 'cf-connecting-ip' });
    const visitor = new Headers({
      'cf-connecting-ip': '198.51.100.1, 203.0.113.9',
      'x-forwarded-for': '10.0.0.1',
    });
    await api
      .forClient(clientIpFrom(visitor, 'cf-connecting-ip'))
      .program('p')
      .catch(() => undefined);
    const sent = new Headers(fetch.mock.calls[0]?.[1]?.headers);
    expect(sent.get('cf-connecting-ip')).toBe('203.0.113.9');
    expect(sent.get('x-forwarded-for')).toBeNull();
    // controls: no configured header, a non-IP value, the base API without a visitor
    expect(clientIpFrom(visitor, undefined)).toBeUndefined();
    expect(
      clientIpFrom(new Headers({ 'cf-connecting-ip': 'evil.example' }), 'cf-connecting-ip'),
    ).toBeUndefined();
    await api.program('q').catch(() => undefined);
    expect(new Headers(fetch.mock.calls[1]?.[1]?.headers).get('cf-connecting-ip')).toBeNull();
    expect(clientIpHeaderFromEnv({ CLIENT_IP_HEADER: 'CF-Connecting-IP' })).toBe('cf-connecting-ip');
    expect(clientIpHeaderFromEnv({ CLIENT_IP_HEADER: 'bad header' })).toBeUndefined();
  });

  it('NIT-F: only a bare host name survives as the official domain', () => {
    const uni = (official_domain: unknown) =>
      decodeUniversities({
        universities: [
          {
            key: 'polimi',
            slug: 'politecnico-di-milano',
            name_en: 'PoliMi',
            country_iso2: 'IT',
            official_domain,
          },
        ],
      }).universities[0]?.officialDomain;
    expect(uni('polimi.it')).toBe('polimi.it');
    for (const bad of [
      'https://polimi.it',
      'polimi.it/x',
      'user@polimi.it',
      'polimi.it:443',
      'localhost',
      '<b>x</b>.it',
    ])
      expect(uni(bad), bad).toBeUndefined();
  });
});
