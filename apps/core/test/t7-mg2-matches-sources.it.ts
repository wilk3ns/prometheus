import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MatchDetailResponse, MatchProfileSummary, PersistedMatchesResponse } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T7 M-0.G2] the matches read model over the real database: GET /matches/:id (owner-only sources, the public wiki's allow-list), the LIST price and the 72 h checkout lock on GET /matches, and GET
 * /matches/profile-summary (owner-only, no date of birth or household income).
 */
describe('[T7 M-0.G2] matches: sources, list price, checkout lock, profile summary', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      FOUNDING_BETA_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    adminSql(
      `UPDATE wiki.program_season_spec SET citations_json = '[{"field_path":"tuition_annual_eur","source_url":"https://www.pw.edu.pl/fees","retrieved_at":"2027-01-02T00:00:00Z","verbatim_quote":"SECRET QUOTE","snapshot_id":"snap-9"},{"field_path":"http_only","source_url":"http://insecure.example/x","retrieved_at":"2027-01-02T00:00:00Z"}]'::jsonb WHERE program_id = '${cat.t2.program_id}'`,
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });

  const list = async (token: string) => {
    const r = await call(h, 'GET', '/api/v1/matches', { token });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return PersistedMatchesResponse.parse(r.body).matches;
  };

  it('GET /matches carries the tier LIST price from the price set in force and the 72 h lock only on the programme that closes within it', async () => {
    const s = await c.buyer('g2-list');
    await c.eligible(s.applicantId, [cat.t1, cat.t2, cat.t3, cat.closingSoon]);
    const prices = adminSql(
      `SELECT t1_eur_cents || ',' || t2_eur_cents || ',' || t3_eur_cents FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE')`,
    )
      .split(',')
      .map(Number);
    const ms = await list(s.accessToken);
    const by = (p: { program_id: string }) => ms.find((m) => m.program_id === p.program_id);
    expect(by(cat.t1)?.unit_list_price_eur_cents).toBe(prices[0]);
    expect(by(cat.t2)?.unit_list_price_eur_cents).toBe(prices[1]);
    expect(by(cat.t3)?.unit_list_price_eur_cents).toBe(prices[2]);
    expect(by(cat.t2)?.checkout_lock).toBeNull();
    expect(by(cat.closingSoon)?.checkout_lock).toBe('DEADLINE_BUFFER');
  });

  it('GET /matches/:id answers the sources with https citations only (no quote, no snapshot id); a foreign or unknown id is 404; no session is 401', async () => {
    const s = await c.buyer('g2-detail');
    await c.eligible(s.applicantId, [cat.t2]);
    const mine = (await list(s.accessToken)).find((m) => m.program_id === cat.t2.program_id);
    expect(mine).toBeDefined();
    const ok = await call(h, 'GET', `/api/v1/matches/${mine?.match_id}`, { token: s.accessToken });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const detail = MatchDetailResponse.parse(ok.body);
    expect(detail.program.official_program_url).toBe('https://www.pw.edu.pl/');
    expect(detail.university.official_domain).toBe('pw.edu.pl');
    expect(detail.season.official_portal_fee_eur_cents).toBe(8500);
    expect(detail.season.citations).toEqual([
      {
        field_path: 'tuition_annual_eur',
        source_url: 'https://www.pw.edu.pl/fees',
        retrieved_at: '2027-01-02T00:00:00Z',
      },
    ]);
    expect(JSON.stringify(ok.body)).not.toMatch(/SECRET QUOTE|snap-9|insecure\.example/);

    const other = await c.buyer('g2-detail-other');
    await c.eligible(other.applicantId, [cat.t2]);
    const foreign = await call(h, 'GET', `/api/v1/matches/${mine?.match_id}`, { token: other.accessToken });
    expect(foreign.status).toBe(404);
    expect((await call(h, 'GET', `/api/v1/matches/${randomUUID()}`, { token: s.accessToken })).status).toBe(
      404,
    );
    expect((await call(h, 'GET', `/api/v1/matches/${mine?.match_id}`, {})).status).toBe(401);
  });

  it("GET /matches/profile-summary is the applicant's own confirmed profile without date of birth or household income; another applicant sees only their own", async () => {
    const s = await c.buyer('g2-profile');
    await c.eligible(s.applicantId, [cat.t1]);
    const r = await call(h, 'GET', '/api/v1/matches/profile-summary', { token: s.accessToken });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const p = MatchProfileSummary.parse(r.body);
    expect(p).toMatchObject({
      diploma_type: 'CIS_11YR_ATTESTAT',
      target_degree: 'BACHELOR',
      gpa_normalized_100: 85,
    });
    expect(Object.keys(r.body as object)).not.toEqual(
      expect.arrayContaining(['dob', 'household_income_under_25k_eur']),
    );
    const none = await c.buyer('g2-profile-none');
    expect(
      (await call(h, 'GET', '/api/v1/matches/profile-summary', { token: none.accessToken })).status,
    ).toBe(404);
  });
});
