import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import type * as Policy from '../src/modules/commerce/domain/campaign-policy.js';
import { auditCountOf, openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { restoreSeed, retireBackofficeCampaigns, setSeedAside } from './support/campaign-it.js';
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

  /** The definer itself, called past the application by a role that may propose. */
  const proposeInDatabase = (id: string): string =>
    q(
      `SELECT created FROM commerce.campaign_propose('${h.admin('FINANCE_ANALYST').id}'::uuid, '${id}'::uuid, 'T8_${id.replaceAll('-', '').slice(0, 24).toUpperCase()}', 'campaign.founding_beta',
          'OPTION_C_VAT_INCLUSIVE', 30, date_trunc('day', now()) + interval '3 days', date_trunc('day', now()) + interval '10 days', 50, 'SEASONAL_SALE')`,
    );
  const CONSTRAINT = `ADD CONSTRAINT chk_pc_beta_label CHECK ((label_key = 'campaign.founding_beta') = (source = 'SEED'))`;
  /** Runs `work` in the schema before 0039, then removes what it stored and puts the constraint back. */
  const withoutConstraint = async (id: string, work: () => Promise<void> | void): Promise<void> => {
    q(`ALTER TABLE commerce.price_campaign DROP CONSTRAINT chk_pc_beta_label`);
    try {
      await work();
    } finally {
      q(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER USER;
         DELETE FROM commerce.price_campaign WHERE id = '${id}';
         ALTER TABLE commerce.price_campaign ENABLE TRIGGER USER;
         ALTER TABLE commerce.price_campaign ${CONSTRAINT}`);
    }
  };

  it('[T8-P13] a policy that does not look at the label is still refused by the database: 409 BETA_TERMS_FIXED, no row', async () => {
    setSeedAside();
    off.label = true;
    try {
      const b = proposal();
      const res = await h.post('FINANCE_ANALYST', `${base}/proposals`, b);
      expect([res.status, res.body['code']], JSON.stringify(res.body)).toEqual([409, 'STATE_CONFLICT']);
      expect(res.body['field_errors']).toEqual([{ path: 'refusal', message: 'BETA_TERMS_FIXED' }]);
      expect(stored(b.id)).toBe('0');
    } finally {
      restoreSeed();
    }
  });

  it('[T8-P13] commerce.campaign_propose called directly cannot store the label (chk_pc_beta_label)', () => {
    const id = randomUUID();
    expect(() => proposeInDatabase(id)).toThrow(/chk_pc_beta_label/);
    expect(stored(id)).toBe('0');
  });

  it('FAILING CONTROL: without the constraint the same direct call stores a second Founding Beta', async () => {
    const id = randomUUID();
    await withoutConstraint(id, () => {
      expect(proposeInDatabase(id)).toBe('t');
      expect(stored(id)).toBe('1');
    });
    expect(stored(id)).toBe('0');
  });

  it('the seeded campaign is the one that carries it', () => {
    expect(q(`SELECT label_key FROM commerce.price_campaign WHERE source = 'SEED'`)).toBe(
      'campaign.founding_beta',
    );
  });
});
