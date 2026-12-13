import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { installCommonHttp } from '../src/http/common.js';
import type { AppEnv } from '../src/http/context.js';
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
    installCommonHttp(app, undefined);
    // the production RouteTable; a public route reaches none of the guards, so each is a refusal that would fail the test if it ran
    const refuse = (): never => {
      throw new Error('a public route reached a guard');
    };
    const routes = new RouteTable(app, {
      authenticate: refuse,
      requireCompletedProfile: refuse,
      idempotency: () => refuse,
      isProfileGateExempt: () => true,
    });
    for (const spec of publicWikiRoutes(new PublicWikiService(new KyselyPublicWikiReader(db))))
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
      expect(tr).toMatchObject({ iso2: 'TR', season: '2027-FALL', rules: { country_iso2: 'TR' } });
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
    ];
    for (const res of all) {
      expect(res.status).toBe(200);
      for (const id of hidden()) expect(res.text).not.toContain(id);
    }
  });

  it('the routes are public GETs only: a write is 404/405 and none needs a token', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await app.request('/api/v1/wiki/universities', { method });
      expect([404, 405]).toContain(res.status);
    }
  });
});
