import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import type * as Policy from '../src/modules/commerce/domain/campaign-policy.js';
import { auditCountOf, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import {
  campaignStatus,
  plantCampaign,
  restoreSeed,
  retireBackofficeCampaigns,
  setSeedAside,
} from './support/campaign-it.js';
import { restoreRolePermissions } from './support/step-up-it.js';

/** Failing control: the policy is not told the label (what it did before the rule). */
const off = vi.hoisted(() => ({ label: false }));
vi.mock('../src/modules/commerce/domain/campaign-policy.js', async (importOriginal) => {
  const real = await importOriginal<typeof Policy>();
  return {
    ...real,
    validateCampaign: (...[candidate, ctx]: Parameters<typeof real.validateCampaign>) => {
      if (!off.label) return real.validateCampaign(candidate, ctx);
      const { labelKey: _label, ...rest } = candidate;
      return real.validateCampaign(rest, ctx);
    },
  };
});

/** [T8-P12][ADR-S-T7-23b][founder directive: the Founding Beta is one campaign, 30 % for 50 seats] its label belongs to the seed alone. */
describe('[T8-P12][ADR-S-T7-23b] no second Founding Beta through the back office', () => {
  let h: RouteHarness;
  const base = '/api/v1/admin/pricing/campaigns';
  const q = (text: string): string => adminSql(text).trim();
  const iso = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

  beforeAll(async () => {
    h = await openRouteHarness();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
  });
  afterEach(() => {
    off.label = false;
    retireBackofficeCampaigns();
  });
  afterAll(async () => {
    retireBackofficeCampaigns();
    restoreRolePermissions(h.admin('SUPER_ADMIN').id);
    await h?.close();
  });

  const proposal = (over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    return {
      id,
      code: `T8_${id.replaceAll('-', '').slice(0, 24).toUpperCase()}`,
      label_key: 'campaign.founding_beta',
      reason_code: 'SEASONAL_SALE',
      catalog: 'OPTION_C_VAT_INCLUSIVE',
      percent: 30,
      starts_at: iso(3),
      ends_at: iso(10),
      seat_cap: 50,
      ...over,
    };
  };
  const stored = (id: string): string => q(`SELECT count(*) FROM commerce.price_campaign WHERE id = '${id}'`);

  it('propose: 422 BETA_TERMS_FIXED at any terms, no row, no audit row (control: the sale label is stored)', async () => {
    setSeedAside();
    try {
      for (const terms of [{ percent: 30, seat_cap: 50 }, { percent: 10 }, { percent: 20, seat_cap: null }]) {
        const b = proposal(terms);
        const res = await h.post('FINANCE_ANALYST', `${base}/proposals`, b);
        expect([res.status, res.body['code']], JSON.stringify(res.body)).toEqual([422, 'VALIDATION_FAILED']);
        expect(res.body['field_errors']).toEqual([{ path: 'violations', message: 'BETA_TERMS_FIXED' }]);
        expect(stored(b.id)).toBe('0');
        expect(auditCountOf('CAMPAIGN_PROPOSE', b.id)).toBe(0);
      }
      const sale = proposal({ label_key: 'campaign.sale' });
      expect((await h.post('FINANCE_ANALYST', `${base}/proposals`, sale)).status).toBe(201);
      expect(stored(sale.id)).toBe('1');
    } finally {
      restoreSeed();
    }
  });

  it('FAILING CONTROL: a policy that does not look at the label stores the row', async () => {
    setSeedAside();
    off.label = true;
    try {
      const b = proposal();
      const res = await h.post('FINANCE_ANALYST', `${base}/proposals`, b);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(stored(b.id)).toBe('1');
    } finally {
      retireBackofficeCampaigns();
      restoreSeed();
    }
  });

  it('approve: a stored proposal with the label (written past the application) is 409 BETA_TERMS_FIXED and stays PROPOSED', async () => {
    const id = plantCampaign({
      status: 'PROPOSED',
      labelKey: 'campaign.founding_beta',
      startsAt: "date_trunc('day', now()) + interval '3 days'",
      endsAt: "date_trunc('day', now()) + interval '10 days'",
    });
    const instant = (column: string): string =>
      q(
        `SELECT to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM commerce.price_campaign WHERE id = '${id}'`,
      );
    const res = await h.signed('SUPER_ADMIN', 'POST', `${base}/${id}/approve`, 'CAMPAIGN_APPROVE', {
      id,
      code: q(`SELECT code FROM commerce.price_campaign WHERE id = '${id}'`),
      percent: 20,
      starts_at: instant('starts_at'),
      ends_at: instant('ends_at'),
      seat_cap: 100,
    });
    expect([res.status, res.body['code']], JSON.stringify(res.body)).toEqual([409, 'STATE_CONFLICT']);
    expect(res.body['field_errors']).toEqual([{ path: 'refusal', message: 'BETA_TERMS_FIXED' }]);
    expect(campaignStatus(id)).toBe('PROPOSED');
  });
});
