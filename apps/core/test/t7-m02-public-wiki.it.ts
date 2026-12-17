import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { ClientAddressGate } from '../src/http/client-address.js';
import { installCommonHttp } from '../src/http/common.js';
import type { AppEnv } from '../src/http/context.js';
import { systemClock } from '@prometheus/kernel';
import { PUBLIC_READ_BUDGETS, publicReadThrottle } from '../src/http/public-read-throttle.js';
import type { RateLimitPort } from '@prometheus/infra-ports';
import {
  PublicCountriesResponse,
  PublicProgramDetail,
  PublicProgramIndexResponse,
  PublicUniversitiesResponse,
  PublicUniversityDetail,
} from '@prometheus/contracts';
import { allowAllLimiter } from './support/ops-api-it.js';
import { RouteTable } from '../src/http/route-table.js';
import {
  KyselyPublicWikiReader,
  PUBLIC_CACHE_CONTROL,
  PublicWikiService,
  publicWikiRoutes,
} from '../src/modules/wikipub/index.js';
import {
  assignSlugs,
  publicCitations,
  resolveSlugOrKey,
  slugOf,
} from '../src/modules/wikipub/domain/public-view.js';
import { seedBlueprintCatalog, type BlueprintCatalog } from './support/blueprint-it.js';

/**
 * [T7-M-0.2][ENG-T7 M-0 item 3, ADR-S-T7-03][guardrails: ACTIVE and non-QUARANTINED only, official source_url citations and verified_at, zero quarantine leaks, public cacheable read] the public Wiki routes
 * `GET /api/v1/wiki/{countries, universities, universities/:slugOrKey, programs/:slugOrKey}` over the REAL `wiki.*` tables as `app_core` (SELECT through `wiki_reader`), through the production RouteTable.
 */
const FORBIDDEN_KEYS =
  /verification_score|locked_fields|slot_completeness|verbatim|snapshot_id|pricing_tier|primary_portal|agent_slice|portal_url|sends_email|credit_card_accepted|minor_consents/;

describe('[T7-M-0.2] public Wiki read model: slug and citation rules (pure)', () => {
  it('slugOf folds diacritics, bounds length and never answers an empty slug', () => {
    expect(slugOf('Politecnico di Milano')).toBe('politecnico-di-milano');
    expect(slugOf('Wrocław University of Science & Technology')).toBe(
      'wroclaw-university-of-science-technology',
    );
    expect(slugOf('  ***  ')).toBe('university');
    expect(slugOf('x'.repeat(200)).length).toBeLessThanOrEqual(80);
  });

  it('assignSlugs gives a colliding name its key as a suffix and leaves a unique one alone; resolveSlugOrKey prefers an exact key', () => {
    const slugs = assignSlugs([
      { id: 'pw', name: 'Warsaw University' },
      { id: 'uw', name: 'Warsaw University' },
      { id: 'agh', name: 'AGH' },
    ]);
    expect(slugs.get('agh')).toBe('agh');
    expect(slugs.get('pw')).toBe('warsaw-university-pw');
    expect(slugs.get('uw')).toBe('warsaw-university-uw');
    expect(resolveSlugOrKey('PW', slugs)).toBe('pw');
    expect(resolveSlugOrKey('warsaw-university-uw', slugs)).toBe('uw');
    expect(resolveSlugOrKey('warsaw-university', slugs)).toBeUndefined(); // ambiguous plain slug names nothing
    expect(resolveSlugOrKey('', slugs)).toBeUndefined();
  });

  it('publicCitations keeps https citations only, once per (field, url), without the quote or the snapshot', () => {
    const good = {
      field_path: 'tuition_annual_eur',
      snapshot_id: null,
      source_url: 'https://www.pw.edu.pl/fees',
      verbatim_quote: 'a quote that must not leave',
      retrieved_at: '2026-12-01T00:00:00Z',
    };
    const out = publicCitations([
      good,
      good,
      { ...good, source_url: 'http://insecure.example/fees' },
      { ...good, field_path: '' },
      'garbage',
    ]);
    expect(out).toEqual([
      {
        field_path: 'tuition_annual_eur',
        source_url: 'https://www.pw.edu.pl/fees',
        retrieved_at: '2026-12-01T00:00:00Z',
      },
    ]);
    expect(publicCitations(null)).toEqual([]);
  });
});

describe('[T7-M-0.2] GET /api/v1/wiki/*: servable nodes only', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let good: BlueprintCatalog;
  let quarantinedUni: BlueprintCatalog;
  let quarantinedSpec: BlueprintCatalog;
  let quarantinedCity: BlueprintCatalog;
  let draftSpec: BlueprintCatalog;
  const get = async (path: string) => {
    const res = await app.request(path);
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      text,
      body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
    };
  };

  beforeAll(async () => {
    db = await connectAs('app_core', itConnection('app_core'));
    app = new Hono<AppEnv>();
    const gate = new ClientAddressGate({ source: 'socket' }, () => undefined);
    installCommonHttp(app, gate);
    // the production RouteTable; a public route reaches none of the guards, so each is a refusal that would fail the test if it ran
    const refuse = (): never => {
      throw new Error('a public route reached a guard');
    };
    const routes = new RouteTable(app, {
      clientAddress: gate,
      authenticate: refuse,
      requireCompletedProfile: refuse,
      idempotency: () => refuse,
      isProfileGateExempt: () => true,
    });
    const throttle = publicReadThrottle({
      rateLimit: allowAllLimiter,
      ipRef: (ip) => ip,
      log: () => undefined,
      clock: systemClock,
    });
    for (const spec of publicWikiRoutes(new PublicWikiService(new KyselyPublicWikiReader(db)), throttle))
      routes.add(spec);

    good = await seedBlueprintCatalog('pwg', { housing: 'DEEP_VERIFIED' });
    quarantinedUni = await seedBlueprintCatalog('pwq', { university: 'QUARANTINED' });
    quarantinedSpec = await seedBlueprintCatalog('pws', { spec: 'QUARANTINED' });
    quarantinedCity = await seedBlueprintCatalog('pwc', { city: 'QUARANTINED' });
    draftSpec = await seedBlueprintCatalog('pwd');
    adminSql(`UPDATE wiki.program_season_spec SET wiki_status = 'DRAFT' WHERE id = '${draftSpec.specId}'`);
  });
  afterAll(async () => {
    await db?.destroy();
  });

  const hidden = (): readonly string[] => [
    quarantinedUni.universityId,
    quarantinedUni.item.program_id,
    quarantinedSpec.universityId,
    quarantinedSpec.item.program_id,
    draftSpec.universityId,
    draftSpec.item.program_id,
  ];

  describe('/universities', () => {
    it('lists the servable university with its slug, names, city and counts; every quarantined, DRAFT-only or spec-less one is absent', async () => {
      const res = await get('/api/v1/wiki/universities?country=TR&limit=100&after=ubpw');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
      const keys = (res.body['universities'] as Array<{ key: string }>).map((u) => u.key);
      expect(keys).toContain(good.universityId);
      expect(keys).toContain(quarantinedCity.universityId); // a quarantined CITY does not hide the university, it drops the city's facts
      for (const id of hidden()) expect(keys, id).not.toContain(id);
      const row = (res.body['universities'] as Array<Record<string, unknown>>).find(
        (u) => u['key'] === good.universityId,
      );
      expect(row).toMatchObject({
        country_iso2: 'TR',
        city_name: 'Blueprint IT city',
        institution_type: 'PUBLIC',
        official_domain: 'example.edu.tr',
        programs_count: 1,
      });
      expect(typeof row?.['slug']).toBe('string');
      const city = (res.body['universities'] as Array<Record<string, unknown>>).find(
        (u) => u['key'] === quarantinedCity.universityId,
      );
      expect(city?.['city_name']).toBeNull();
    });

    it('a response never carries a score, a lock, a slot map, a quote, a portal or a commercial tier', async () => {
      for (const path of [
        '/api/v1/wiki/universities?country=TR&limit=100',
        `/api/v1/wiki/universities/${good.universityId}`,
        `/api/v1/wiki/programs/${good.item.program_id}`,
        '/api/v1/wiki/countries',
      ]) {
        const res = await get(path);
        expect(res.status, path).toBe(200);
        expect(res.text, path).not.toMatch(FORBIDDEN_KEYS);
      }
    });

    it('keyset pagination: limit 1 walks the servable set once, next_after is null at the end', async () => {
      const seen: string[] = [];
      // the shared database holds the universities of other files: start just before this file's own keys (every one begins `ubpw`)
      let after: string | undefined = 'ubpw';
      for (let i = 0; i < 12; i += 1) {
        const res = await get(
          `/api/v1/wiki/universities?country=TR&limit=1${after === undefined ? '' : `&after=${encodeURIComponent(after)}`}`,
        );
        expect(res.status).toBe(200);
        const page = res.body['universities'] as Array<{ key: string }>;
        seen.push(...page.map((u) => u.key));
        after = (res.body['next_after'] as string | null | undefined) ?? undefined;
        if (after === undefined || after === null) break;
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).toContain(good.universityId);
      expect([...seen].sort()).toEqual(seen);
    });

    it('a bad query is 400 (unknown key, a country outside the destinations, a limit past the cap)', async () => {
      for (const q of ['bogus=1', 'country=XX', 'limit=101', 'limit=0'])
        expect((await get(`/api/v1/wiki/universities?${q}`)).status, q).toBe(400);
    });
  });

  describe('/universities/:slugOrKey', () => {
    it('serves the university by key and by slug with its city, housing, servable programs and https citations', async () => {
      const byKey = await get(`/api/v1/wiki/universities/${good.universityId}`);
      expect(byKey.status).toBe(200);
      expect(byKey.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
      expect(byKey.body).toMatchObject({
        key: good.universityId,
        country_iso2: 'TR',
        city: { key: good.cityId, name: 'Blueprint IT city' },
        housing: [{ rates_season: '2026-2027', monthly_min_eur: 120, monthly_max_eur: 300 }],
      });
      expect((byKey.body['programs'] as Array<{ key: string }>).map((p) => p.key)).toEqual([
        good.item.program_id,
      ]);
      expect(byKey.body['citations']).toEqual([
        {
          field_path: 'x',
          source_url: 'https://example.test/official',
          retrieved_at: '2026-12-01T00:00:00Z',
        },
      ]);
      const bySlug = await get(`/api/v1/wiki/universities/${String(byKey.body['slug'])}`);
      expect(bySlug.status).toBe(200);
      expect(bySlug.body['key']).toBe(good.universityId);
    });

    it('a QUARANTINED university, one with only a QUARANTINED / DRAFT spec and an unknown key are the SAME 404 (the route never says whether a quarantined node exists)', async () => {
      const unknown = await get('/api/v1/wiki/universities/no-such-university');
      expect(unknown.status).toBe(404);
      for (const id of [quarantinedUni.universityId, quarantinedSpec.universityId, draftSpec.universityId]) {
        const res = await get(`/api/v1/wiki/universities/${id}`);
        expect(res.status, id).toBe(404);
        expect(res.body['code']).toBe(unknown.body['code']);
        expect(res.text).not.toContain(id);
      }
    });

    it('a university whose spec is repaired is served; whose spec is quarantined again is not (CONTROL both ways)', async () => {
      const c = await seedBlueprintCatalog('pwr', { spec: 'QUARANTINED' });
      expect((await get(`/api/v1/wiki/universities/${c.universityId}`)).status).toBe(404);
      adminSql(
        `UPDATE wiki.program_season_spec SET verification_depth = 'BASELINE' WHERE id = '${c.specId}'`,
      );
      expect((await get(`/api/v1/wiki/universities/${c.universityId}`)).status).toBe(200);
      adminSql(
        `UPDATE wiki.program_season_spec SET verification_depth = 'QUARANTINED' WHERE id = '${c.specId}'`,
      );
      expect((await get(`/api/v1/wiki/universities/${c.universityId}`)).status).toBe(404);
    });

    it('a path segment that cannot name a node is 404, never an error or an echo', async () => {
      for (const seg of ['%00', '..%2F..%2Fetc', "a'b", 'x'.repeat(200), '%E0%A4%A'])
        expect((await get(`/api/v1/wiki/universities/${seg}`)).status, seg).toBe(404);
    });
  });

  describe('/programs/:slugOrKey', () => {
    it('serves the program with its university, the servable seasons, the deadline, tuition and https citations', async () => {
      const res = await get(`/api/v1/wiki/programs/${good.item.program_id}`);
      expect(res.status, res.text).toBe(200);
      expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
      expect(res.body).toMatchObject({
        key: good.item.program_id,
        university_key: good.universityId,
        degree_level: 'BACHELOR',
        instruction_language: 'en',
        official_program_url: 'https://example.edu.tr/program',
        university: { key: good.universityId, country_iso2: 'TR' },
      });
      const [season] = res.body['seasons'] as Array<Record<string, unknown>>;
      expect(season).toMatchObject({
        season: '2027-FALL',
        tuition_annual_eur: 4000,
        official_portal_fee_eur_cents: 8500,
        verification_depth: 'DEEP_VERIFIED',
      });
      expect(season?.['app_window_close_at']).toBe('2027-07-15T21:59:00.000Z');
      expect(season?.['citations']).toEqual([
        {
          field_path: 'x',
          source_url: 'https://example.test/official',
          retrieved_at: '2026-12-01T00:00:00Z',
        },
      ]);
      expect((await get(`/api/v1/wiki/programs/${String(res.body['slug'])}`)).status).toBe(200);
    });

    it('a program whose only spec is QUARANTINED or DRAFT, or whose university is QUARANTINED, is 404; the existing /wiki/programs list keeps working', async () => {
      for (const id of [
        quarantinedSpec.item.program_id,
        draftSpec.item.program_id,
        quarantinedUni.item.program_id,
      ]) {
        const res = await get(`/api/v1/wiki/programs/${encodeURIComponent(id)}`);
        expect(res.status, id).toBe(404);
        expect(res.text).not.toContain(id);
      }
    });
  });

  describe('/countries', () => {
    it('lists the country rule with its season, counts and citations; a QUARANTINED rule is absent and a repaired one appears (CONTROL)', async () => {
      const res = await get('/api/v1/wiki/countries?season=2027-FALL');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe(PUBLIC_CACHE_CONTROL);
      const tr = (res.body['countries'] as Array<Record<string, unknown>>).find((c) => c['iso2'] === 'TR');
      expect(tr).toMatchObject({ iso2: 'TR', season: '2027-FALL' });
      expect(tr, 'free-form rules JSON is not public (R1)').not.toHaveProperty('rules');
      expect(tr?.['universities_count']).toBeGreaterThanOrEqual(2);
      expect(tr?.['programs_count']).toBeGreaterThanOrEqual(2);
      const season = '2098-FALL';
      adminSql(
        `INSERT INTO wiki.destination_country_rule (id, country_iso2, admission_season, rules_payload_json, verification_depth)
         VALUES (gen_random_uuid(), 'DE', '${season}', '{"country_iso2":"DE"}', 'QUARANTINED')`,
      );
      expect((await get(`/api/v1/wiki/countries?season=${season}`)).body['countries']).toEqual([]);
      adminSql(
        `UPDATE wiki.destination_country_rule SET verification_depth = 'BASELINE' WHERE admission_season = '${season}'`,
      );
      expect(
        ((await get(`/api/v1/wiki/countries?season=${season}`)).body['countries'] as unknown[]).length,
      ).toBe(1);
      adminSql(`DELETE FROM wiki.destination_country_rule WHERE admission_season = '${season}'`);
    });

    it('a malformed season is 400', async () => {
      expect((await get('/api/v1/wiki/countries?season=soon')).status).toBe(400);
    });
  });

  it('NO quarantine leak: nothing a hidden node owns (id, program, name) appears in ANY public response', async () => {
    const all = [
      await get('/api/v1/wiki/countries'),
      await get('/api/v1/wiki/universities?limit=100'),
      await get('/api/v1/wiki/universities?country=TR&limit=100'),
      await get(`/api/v1/wiki/universities/${good.universityId}`),
      await get(`/api/v1/wiki/programs/${good.item.program_id}`),
      await get('/api/v1/wiki/program-index'),
    ];
    for (const res of all) {
      expect(res.status).toBe(200);
      for (const id of hidden()) expect(res.text).not.toContain(id);
    }
  });

  it('[R1] NO quote leak: a verbatim quote stored ANYWHERE (a citation, the free-form country rules, the university rules, the display names) is on no public route', async () => {
    const season = '2097-FALL';
    const canary = (n: string) => `CANARY-QUOTE-${n}-${season}`;
    adminSql(
      `INSERT INTO wiki.destination_country_rule (id, country_iso2, admission_season, rules_payload_json, citations_json, verification_depth)
       VALUES (gen_random_uuid(), 'DE', '${season}', '{"country_iso2":"DE","visa":{"verbatim_quote":"${canary('RULES')}"},"quote":"${canary('LOOSE')}"}',
               '[{"field_path":"rules_payload_json.visa","snapshot_id":null,"source_url":"https://www.example.eu/visa","verbatim_quote":"${canary('CITATION')}","retrieved_at":"2026-12-01T00:00:00Z"}]', 'BASELINE')`,
    );
    adminSql(
      `UPDATE wiki.university SET general_rules_json = '{"rankings":{"verbatim_quote":"${canary('GENERAL')}"}}', display_names_json = '{"en":"Good University","az":"Yaxşı"}'
        WHERE id = '${good.universityId}'`,
    );
    // payment data and internal ids inside the free-form payloads (R3B MED-2): stored, never public
    adminSql(
      `UPDATE wiki.destination_country_rule SET rules_payload_json = rules_payload_json || '{"fees":{"iban":"CANARY-PAYMENT-IBAN","swift":"CANARY-PAYMENT-SWIFT","beneficiary":"CANARY-PAYMENT-BENEFICIARY"},"university_id":"x","city_id":"y"}'::jsonb WHERE admission_season = '${season}'`,
    );
    try {
      // CONTROL: the quotes ARE in the database (the absence below is not vacuous)
      expect(
        adminSql(
          `SELECT count(*) FROM wiki.destination_country_rule WHERE rules_payload_json::text LIKE '%${canary('RULES')}%' AND rules_payload_json::text LIKE '%CANARY-PAYMENT-IBAN%'`,
        ),
      ).toBe('1');
      expect(
        adminSql(
          `SELECT count(*) FROM wiki.university WHERE general_rules_json::text LIKE '%${canary('GENERAL')}%'`,
        ),
      ).toBe('1');
      const all = [
        await get(`/api/v1/wiki/countries?season=${season}`),
        await get('/api/v1/wiki/countries'),
        await get('/api/v1/wiki/universities?limit=100'),
        await get(`/api/v1/wiki/universities/${good.universityId}`),
        await get(`/api/v1/wiki/programs/${good.item.program_id}`),
        await get('/api/v1/wiki/program-index'),
      ];
      expect((all[0]?.body['countries'] as unknown[]).length).toBe(1); // the canary country is served, with its https citation
      for (const res of all) {
        expect(res.status).toBe(200);
        expect(res.text).not.toContain('CANARY-QUOTE');
        expect(res.text).not.toMatch(/verbatim|"quote"|snapshot_id/i);
        expect(res.text).not.toMatch(/iban|swift|beneficiary|"university_id"|"city_id"/i);
        expect(res.text).not.toContain('official requirement quote used by the integration seed');
      }
      // an allow-listed name still shows; the foreign key beside it does not
      const uni = await get(`/api/v1/wiki/universities/${good.universityId}`);
      expect(uni.body['display_names']).toEqual({ en: 'Good University', az: 'Yaxşı' });
    } finally {
      adminSql(`DELETE FROM wiki.destination_country_rule WHERE admission_season = '${season}'`);
      adminSql(
        `UPDATE wiki.university SET general_rules_json = '{}', display_names_json = '{}' WHERE id = '${good.universityId}'`,
      );
    }
  });

  it('[R1] every public answer parses with its @prometheus/contracts schema (an extra field is stripped), all instants are UTC', async () => {
    const countries = PublicCountriesResponse.parse((await get('/api/v1/wiki/countries')).body);
    expect(countries.countries.length).toBeGreaterThan(0);
    // the shared integration database holds hundreds of servable universities: walk the keyset pages until the seeded one shows up
    let list = PublicUniversitiesResponse.parse((await get('/api/v1/wiki/universities?limit=100')).body);
    for (let i = 0; i < 100 && !list.universities.some((u) => u.key === good.universityId); i += 1) {
      if (list.next_after === null) break;
      list = PublicUniversitiesResponse.parse(
        (await get(`/api/v1/wiki/universities?limit=100&after=${encodeURIComponent(list.next_after)}`)).body,
      );
    }
    expect(list.universities.map((u) => u.key)).toContain(good.universityId);
    const uni = PublicUniversityDetail.parse(
      (await get(`/api/v1/wiki/universities/${good.universityId}`)).body,
    );
    expect(uni.programs.length).toBeGreaterThan(0);
    const program = PublicProgramDetail.parse(
      (await get(`/api/v1/wiki/programs/${good.item.program_id}`)).body,
    );
    expect(program.seasons.length).toBeGreaterThan(0);
    for (const season of program.seasons) expect(season.app_window_close_at).toMatch(/Z$/);
    // CONTROL: the schema STRIPS a field the route must not send (parse-and-strip is what the boundary does)
    const stripped = PublicUniversityDetail.parse({
      ...uni,
      general_rules: { iban: 'X' },
      city: { ...uni.city, city_id: 'c' },
    });
    expect(JSON.stringify(stripped)).not.toMatch(/general_rules|iban|city_id/);
  });

  it('[R1] GET /wiki/program-index lists every servable program with its slug, its university slug and a verified date, keyset-paged; a hidden program is absent', async () => {
    const full = PublicProgramIndexResponse.parse((await get('/api/v1/wiki/program-index?limit=1000')).body);
    const mine = full.programs.find((p) => p.key === good.item.program_id);
    expect(mine).toBeDefined();
    expect(mine?.university_key).toBe(good.universityId);
    expect(mine?.slug).toBeTruthy();
    expect(mine?.university_slug).toBeTruthy();
    expect(Number.isNaN(Date.parse(mine?.verified_at ?? ''))).toBe(false);
    for (const id of hidden()) expect(full.programs.map((p) => p.key)).not.toContain(id); // CONTROL: quarantined / draft are not listed
    // the slug resolves back to the same program through the detail route
    const detail = await get(`/api/v1/wiki/programs/${mine?.slug ?? ''}`);
    expect(detail.body['key']).toBe(good.item.program_id);
    // keyset paging walks the same list
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 500; i += 1) {
      const page = PublicProgramIndexResponse.parse(
        (
          await get(
            `/api/v1/wiki/program-index?limit=2${after === null ? '' : `&after=${encodeURIComponent(after)}`}`,
          )
        ).body,
      );
      expect(page.programs.length).toBeLessThanOrEqual(2);
      seen.push(...page.programs.map((p) => p.key));
      after = page.next_after;
      if (after === null) break;
    }
    expect(seen).toEqual(full.programs.map((p) => p.key));
  });

  it('[R1 C2 MED-3] the slug and detail routes take NO query: any query string is a 400 (a cache-busting ?x=<random> never reaches the content reads); the same path without it, and the list routes with their documented params, are the controls', async () => {
    const uniPath = `/api/v1/wiki/universities/${good.universityId}`;
    const progPath = `/api/v1/wiki/programs/${good.item.program_id}`;
    for (const path of [uniPath, progPath]) {
      expect((await get(path)).status).toBe(200);
      for (const query of ['?x=1', '?x=' + randomUUID(), '?season=2026', '?limit=1']) {
        const res = await get(`${path}${query}`);
        expect(res.status, `${path}${query}`).toBe(400);
        expect(res.body['code']).toBe('VALIDATION_FAILED');
      }
    }
    expect((await get('/api/v1/wiki/universities?limit=1')).status).toBe(200);
    expect((await get('/api/v1/wiki/program-index?limit=1')).status).toBe(200);
    expect((await get('/api/v1/wiki/countries?season=2026-FALL')).status).toBe(200);
  });

  it('[R1] every public Wiki route counts against the per-address budget: the request over it is 429 with Retry-After on each of the four routes; another address is the control', async () => {
    const counts = new Map<string, number>();
    const limiter = {
      hit: (key: string, limit: number) => {
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return Promise.resolve({ allowed: n <= limit, retryAfterSeconds: 17 });
      },
    } as unknown as RateLimitPort;
    const limitedApp = new Hono<AppEnv>();
    const limitedGate = new ClientAddressGate(
      { source: 'header', header: 'x-test-ip', required: false },
      () => undefined,
    );
    installCommonHttp(limitedApp, limitedGate);
    const refuse = (): never => {
      throw new Error('a public route reached a guard');
    };
    const table = new RouteTable(limitedApp, {
      clientAddress: limitedGate,
      authenticate: refuse,
      requireCompletedProfile: refuse,
      idempotency: () => refuse,
      isProfileGateExempt: () => true,
    });
    const throttle = publicReadThrottle({
      rateLimit: limiter,
      ipRef: (ip) => ip,
      log: () => undefined,
      clock: systemClock,
    });
    for (const spec of publicWikiRoutes(new PublicWikiService(new KyselyPublicWikiReader(db)), throttle))
      table.add(spec);
    const ask = (path: string, ip: string) => limitedApp.request(path, { headers: { 'x-test-ip': ip } });
    const countries = '/api/v1/wiki/countries';
    const list = '/api/v1/wiki/universities?limit=1';
    const university = '/api/v1/wiki/universities/no-such-slug';
    const program = '/api/v1/wiki/programs/no-such-slug';
    // the budget is shared by the four routes (one bucket per address): spend it, then every route refuses
    for (let i = 0; i < PUBLIC_READ_BUDGETS.wiki.limit; i += 1)
      await ask(i % 2 === 0 ? countries : list, '9.9.9.9');
    for (const path of [countries, list, university, program]) {
      const res = await ask(path, '9.9.9.9');
      expect(res.status, path).toBe(429);
      expect(res.headers.get('retry-after'), path).toBe('17');
    }
    // CONTROL: another address is served, and an unknown slug there is the uniform 404 (not a 429)
    expect((await ask(university, '8.8.8.8')).status).toBe(404);
    expect((await ask(countries, '8.8.8.8')).status).toBe(200);
  });

  it('the routes are public GETs only: a write is 404/405 and none needs a token', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.request('/api/v1/wiki/universities', { method });
      expect([404, 405]).toContain(res.status);
    }
  });
});
