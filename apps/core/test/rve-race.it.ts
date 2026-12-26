import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { runTx } from '@prometheus/db';
import { FieldDigester, appendVatEvidenceIn } from '../src/modules/compliance/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { ObligationWriter, SettlementStore } from '../src/modules/commerce/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, openRveObligation, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G5][P-RVE][consult 2 / annex-H H-B] RECORD_VAT_EVIDENCE writes exactly one POST_PAYMENT row per order outside
 * L0: the obligation `FOR UPDATE` + attempts fence is the owner, `uq_vat_evidence_post_payment_order` the backstop.
 * Failing controls: without the fence the index still holds (23505); without both, duplicates.
 */
describe('[T4-G5][P-RVE] RECORD_VAT_EVIDENCE outside L0', () => {
  let h: Harness;
  let cat: Catalog;
  let store: SettlementStore;
  let digester: FieldDigester;
  const log: Array<Record<string, unknown>> = [];
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    const ids = createUuidV7Generator(systemClock);
    digester = new FieldDigester(await h.runtime.adapters.secrets.getSecret('compliance_digest_key'));
    store = new SettlementStore({
      db: h.runtime.db,
      ids,
      clock: systemClock,
      writer: new ObligationWriter(ids, (e) => log.push(e)),
      digester,
      incidents: new TicketIncidentSink(h.runtime.db, ids),
      log: (e) => log.push(e),
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  /** An order with its CHECKOUT evidence row, and an open RECORD_VAT_EVIDENCE obligation claimed TWICE (lease expiry). */
  const rveOrder = async (tag: string) => {
    const s = await c.buyer(tag);
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    const { id, claim } = await openRveObligation(h, orderId);
    return { orderId, id, claim };
  };

  const postRows = async (orderId: string) =>
    Number(
      (
        await sql<{ n: string }>`SELECT count(*) AS n FROM compliance.non_eu_vat_evidence
                                  WHERE order_id = ${orderId}::uuid AND evidence_phase = 'POST_PAYMENT'`.execute(
          db(),
        )
      ).rows[0]?.n,
    );

  it('100 rounds: two workers racing on one obligation (stale + live claim) write exactly one POST_PAYMENT row', async () => {
    for (let round = 0; round < 100; round += 1) {
      const o = await rveOrder(`rve-${round}`);
      const first = await o.claim();
      // the first worker stalls past its lease; a second claim (attempts 2) is the live one
      await sql`UPDATE apps.due_timer SET run_at = now() WHERE dedupe_key = ${`drive:${o.id}`}`.execute(db());
      const second = await o.claim();
      const results = await Promise.all([store.recordVatEvidence(first), store.recordVatEvidence(second)]);
      expect(
        results.filter((r) => r === 'DONE'),
        `round ${round}`,
      ).toHaveLength(1);
      expect(await postRows(o.orderId), `round ${round}`).toBe(1);
    }
  }, 300_000);

  it('NULL card country (non-EU IP, never paid): one row, retries are no-ops, and l-7 still finds the CHECKOUT row', async () => {
    const o = await rveOrder('rve-null');
    const claimed = await o.claim();
    expect(await store.recordVatEvidence(claimed)).toBe('DONE');
    expect(await postRows(o.orderId)).toBe(1);
    const row = await sql<{
      card: string | null;
    }>`SELECT card_bin_country AS card FROM compliance.non_eu_vat_evidence
      WHERE order_id = ${o.orderId}::uuid AND evidence_phase = 'POST_PAYMENT'`.execute(db());
    expect(row.rows[0]?.card).toBeNull();
    // a replay of the same claim is fenced; a new obligation for the same order finds the row and records nothing
    expect(await store.recordVatEvidence(claimed)).toBe('FENCE_LOST');
    expect(await postRows(o.orderId)).toBe(1);
    const checkout = await sql<{ n: string }>`SELECT count(*) AS n FROM compliance.non_eu_vat_evidence
      WHERE order_id = ${o.orderId}::uuid AND evidence_phase = 'CHECKOUT' AND outcome = 'ACCEPTED'`.execute(
      db(),
    );
    expect(checkout.rows[0]?.n).toBe('1');
  });

  it('[R4-N2] the row records the verdict its obligation was queued with: a REJECTED one queued before P11 is never written as ACCEPTED', async () => {
    const verdictOf = async (tag: string, reason: 'ACCEPTED' | 'REJECTED') => {
      const o = await rveOrder(tag);
      adminSql(`UPDATE commerce.settlement_obligation SET reason_code = '${reason}' WHERE id = '${o.id}'`);
      expect(await store.recordVatEvidence(await o.claim())).toBe('DONE');
      return adminSql(
        `SELECT outcome FROM compliance.non_eu_vat_evidence WHERE order_id = '${o.orderId}' AND evidence_phase = 'POST_PAYMENT'`,
      );
    };
    expect(await verdictOf('rve-rejected', 'REJECTED')).toBe('REJECTED');
    expect(await verdictOf('rve-accepted', 'ACCEPTED')).toBe('ACCEPTED');
  });

  it('control: without the fence the unique index still stops the duplicate; without both, concurrent appends duplicate', async () => {
    const o = await rveOrder('rve-control');
    // the same append the handler performs, WITHOUT the obligation fence
    const insert = () =>
      runTx(db(), 'DEFAULT', (trx) =>
        appendVatEvidenceIn(trx, digester, {
          id: randomUUID(),
          orderId: o.orderId,
          attemptId: randomUUID(),
          ipCountry: 'AZ',
          cardBinCountry: null,
          declaredResidency: 'AZ',
          vpnDetected: false,
          asn: null,
          fxRateSource: 'ECB',
          fxRate: '1.8800',
          outcome: 'ACCEPTED',
          clientIp: null,
          createdAt: new Date(),
          evidencePhase: 'POST_PAYMENT',
        }),
      );
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
    expect(await postRows(o.orderId)).toBe(1);
    // the WORM table cannot be altered in a test: model "fence AND index removed" on a scratch table
    const t = `rve_control_${randomUUID().slice(0, 8)}`;
    const unique = `CREATE UNIQUE INDEX ON public.${t} (order_id) WHERE evidence_phase = 'POST_PAYMENT'`;
    adminSql(`CREATE TABLE public.${t} (order_id uuid, evidence_phase text)`);
    try {
      adminSql(
        `INSERT INTO public.${t} VALUES ('${o.orderId}', 'POST_PAYMENT'), ('${o.orderId}', 'POST_PAYMENT')`,
      );
      expect(adminSql(`SELECT count(*) FROM public.${t}`)).toBe('2'); // duplicates when nothing owns exactly-once
      adminSql(`TRUNCATE public.${t}`);
      adminSql(unique);
      expect(() =>
        adminSql(
          `INSERT INTO public.${t} VALUES ('${o.orderId}', 'POST_PAYMENT'), ('${o.orderId}', 'POST_PAYMENT')`,
        ),
      ).toThrow(); // the same partial unique index as 0007 is what owns it
    } finally {
      adminSql(`DROP TABLE public.${t}`);
    }
  });
});
