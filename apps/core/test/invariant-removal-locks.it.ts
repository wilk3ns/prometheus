import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql, type Transaction } from 'kysely';
import { runTx, type DB } from '@prometheus/db';
import type * as Locks from '../src/modules/commerce/infra/locks.js';
import { SettlementStore } from '../src/modules/commerce/index.js';
import {
  appendVatEvidenceIn,
  verifyComplianceChains,
  type VatEvidenceRecord,
} from '../src/modules/compliance/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import {
  adminCleanupTx,
  adminSql,
  commerceIt,
  openRveObligation,
  seedCatalog,
  settlementStoreFor,
  type Catalog,
} from './support/commerce-it.js';

/**
 * Removal switches (consult-4 TQ1): a removed lock is a named production primitive swapped for its non-locking twin by
 * `vi.mock`; there is no production toggle. L10 lives in SQL (the chain trigger), so its mutant is a test-local DDL swap.
 */
const removed = vi.hoisted(() => ({ l2: false }));
vi.mock('../src/modules/commerce/infra/locks.js', async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  return {
    ...real,
    lockOrder: (...a: Parameters<typeof real.lockOrder>) =>
      removed.l2
        ? a[0].selectFrom('commerce.order').select('status').where('id', '=', a[1]).executeTakeFirst()
        : real.lockOrder(...a),
  };
});

describe('[T4-G5][consult-4 TQ1] lock removal breaks the invariant (or a named second owner holds it)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    removed.l2 = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const evidenceRecord = (): VatEvidenceRecord => ({
    id: randomUUID(),
    orderId: null,
    attemptId: randomUUID(),
    ipCountry: 'AZ',
    cardBinCountry: null,
    declaredResidency: 'AZ',
    vpnDetected: false,
    asn: null,
    fxRateSource: 'ECB',
    fxRate: '1.8800',
    outcome: 'ACCEPTED',
    clientIp: '203.0.113.9',
    createdAt: new Date(),
  });

  // ---- L2 in T-EVENT vs T-PAID ---------------------------------------------------------------------------------

  /**
   * T-PAID in flight: the order row is locked (L1 -> L2) and flipped to PAID, the commit is held back. A
   * `payment_intent.canceled` webhook (T-EVENT) arrives meanwhile.
   */
  const eventVsPaid = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => (locked = r));
    const paid = runTx(db(), 'COMMERCE', async (trx: Transaction<DB>) => {
      await sql`SELECT id FROM commerce."order" WHERE id = ${placed.orderId}::uuid FOR UPDATE`.execute(trx);
      await sql`UPDATE commerce."order" SET status = 'PAID', paid_at = now() WHERE id = ${placed.orderId}::uuid`.execute(
        trx,
      );
      locked();
      await sql`SELECT pg_sleep(0.6)`.execute(trx);
    });
    await lockedP;
    await sleep(150);
    const res = await c.webhook(c.fake().signedEvent('payment_intent.canceled', placed.intentId));
    await paid;
    await c.settle();
    const closes = (await c.obligations(placed.orderId)).filter((o) => o.kind === 'CLOSE_ORDER');
    return { orderId: placed.orderId, status: (await c.orderRow(placed.orderId)).status, closes, res };
  };

  it('[L2/T-EVENT] with L2: the webhook waits for T-PAID, sees PAID and enqueues no close', async () => {
    const r = await eventVsPaid('l2-real');
    expect(r.res.status).toBe(200);
    expect(r.status).toBe('PAID');
    expect(r.closes).toHaveLength(0);
  });

  it('[L2/T-EVENT] control: L2 removed -> a CLOSE_ORDER is enqueued on a PAID order, but T-CLOSE CAS holds it PAID', async () => {
    removed.l2 = true;
    try {
      const r = await eventVsPaid('l2-mutant');
      expect(r.closes).toHaveLength(1); // the decision was taken on a stale status: L2's whole job
      expect(r.status).toBe('PAID'); // ... and the second owner (T-CLOSE's CAS) keeps the money state
    } finally {
      removed.l2 = false;
    }
  });

  it('[L2/T-EVENT] control: L2 AND the T-CLOSE CAS removed -> the PAID order is CANCELLED (breaks)', async () => {
    const { writer } = await settlementStoreFor(h);
    // T-CLOSE without its CAS: same lock, no status / PI compare (the credit function is a third owner: see close-vs-paid)
    const noCas = vi
      .spyOn(SettlementStore.prototype, 'closeIn')
      .mockImplementation(async (trx, claimed, _pi, reason) => {
        await sql`UPDATE commerce."order" SET status = 'CANCELLED', close_reason = ${reason}
                   WHERE id = ${claimed.ob.orderId}::uuid`.execute(trx);
        return (await writer.settleIn(trx, claimed, 'SUCCEEDED', 'CLOSED')) ? 'DONE' : 'FENCE_LOST';
      });
    removed.l2 = true;
    try {
      const r = await eventVsPaid('l2-both');
      expect(r.closes).toHaveLength(1);
      expect(r.status).toBe('CANCELLED');
    } finally {
      removed.l2 = false;
      noCas.mockRestore();
    }
  });

  // ---- L10: the chain advisory lock + chain_head row lock (SQL trigger) vs two evidence writers------------------

  const FN = 'compliance.chain_before_insert()';
  const forks = async (since: string): Promise<number> =>
    Number(
      (
        await sql<{ n: string }>`SELECT count(*) AS n FROM (
          SELECT prev_record_sha256 FROM compliance.non_eu_vat_evidence
           WHERE created_at >= ${since}::timestamptz GROUP BY 1 HAVING count(*) > 1) f`.execute(db())
      ).rows[0]?.n,
    );

  /** What a test created in the WORM chain, collected so cleanup deletes by id (never by a time window). */
  const created = { orderIds: [] as string[], directIds: [] as string[] };

  /** `n` RECORD_VAT_EVIDENCE writers and `n` direct evidence appends (no L0), all inside the same instant. */
  const chainRound = async (n: number) => {
    const { store, digester } = await settlementStoreFor(h);
    const claims = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const s = await c.buyer(`l10-${i}-${randomUUID().slice(0, 4)}`);
        const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
        created.orderIds.push(orderId);
        return (await openRveObligation(h, orderId)).claim();
      }),
    );
    await Promise.all([
      ...claims.map((cl) => store.recordVatEvidence(cl)),
      ...claims.map(() => {
        const ev = evidenceRecord();
        created.directIds.push(ev.id);
        return runTx(db(), 'DEFAULT', (trx) => appendVatEvidenceIn(trx, digester, ev));
      }),
    ]);
  };

  /** pg_proc attributes that the mutant must keep and the restore must give back byte for byte. */
  const fnAttributes = () =>
    adminSql(
      `SELECT prosecdef::text || '|' || coalesce(proconfig::text, '') || '|' || pg_get_userbyid(proowner) || '|' || coalesce(proacl::text, '')
         FROM pg_proc WHERE oid = '${FN}'::regprocedure`,
    );
  /** Both chain triggers must keep executing the function (a mutant that rebinds a trigger would prove nothing). */
  const chainTriggers = () =>
    adminSql(
      `SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger
        WHERE tgfoid = '${FN}'::regprocedure AND NOT tgisinternal`,
    );
  const TRIGGERS = 'trg_chain_attestation,trg_chain_vat_evidence';

  it('[L10] with the lock pair: 25 rounds of RVE + direct-append concurrency never fork the chain, and it verifies', async () => {
    const since = adminSql('SELECT clock_timestamp()');
    for (let i = 0; i < 25; i += 1) {
      await chainRound(2);
      expect(await forks(since), `round ${i}`).toBe(0);
    }
    const { digester } = await settlementStoreFor(h);
    for (const report of await verifyComplianceChains(h.runtime.commerce.compliance, digester))
      expect(report.ok, JSON.stringify(report)).toBe(true);
  }, 600_000);

  it('[L10] control: advisory lock + chain_head FOR UPDATE removed -> the chain forks (and is repaired afterwards)', async () => {
    const original = adminSql(`SELECT pg_get_functiondef('${FN}'::regprocedure)`);
    const attributes = fnAttributes();
    expect(chainTriggers()).toBe(TRIGGERS);
    const mutant = original
      .replace(/^\s*PERFORM pg_catalog\.pg_advisory_xact_lock\(.*\);\s*$/m, '')
      .replace(/(FROM compliance\.chain_head WHERE table_name = TG_TABLE_NAME) FOR UPDATE;/, '$1;');
    expect(mutant).not.toBe(original);
    expect(mutant).not.toMatch(/pg_advisory_xact_lock|FOR UPDATE/);
    // the mutant differs ONLY in the two lock tokens: same security attributes, same search_path pin
    expect(mutant).toMatch(/SECURITY DEFINER/);
    expect(mutant).toMatch(/SET search_path TO 'pg_catalog', 'compliance', 'pg_temp'/);
    const head0 = adminSql(
      `SELECT record_sha256 FROM compliance.chain_head WHERE table_name = 'non_eu_vat_evidence'`,
    );
    const createdBefore = { orders: created.orderIds.length, direct: created.directIds.length };
    let forked = 0;
    const since = adminSql('SELECT clock_timestamp()');
    adminSql(mutant);
    try {
      expect(chainTriggers()).toBe(TRIGGERS); // the triggers are bound to the (now mutated) function
      for (let i = 0; i < 40 && forked === 0; i += 1) {
        await chainRound(3);
        forked = await forks(since);
      }
    } finally {
      adminSql(original);
      // the WORM chain cannot be edited by the application: the superuser removes exactly the rows THIS test created
      // (by id) and rewinds the head, in ONE transaction with the trigger bypass scoped to it (SET LOCAL)
      const orderIds = created.orderIds.slice(createdBefore.orders);
      const directIds = created.directIds.slice(createdBefore.direct);
      const ids = (xs: readonly string[]) => (xs.length === 0 ? "''" : xs.map((x) => `'${x}'`).join(','));
      const evidence = `SELECT id FROM compliance.non_eu_vat_evidence WHERE order_id IN (${ids(orderIds)}) OR id IN (${ids(directIds)})`;
      adminCleanupTx([
        `DELETE FROM compliance.applicant_vat_evidence_link WHERE evidence_id IN (${evidence})`,
        `DELETE FROM compliance.non_eu_vat_evidence WHERE id IN (${evidence})`,
        `UPDATE compliance.chain_head SET record_sha256 = '${head0}' WHERE table_name = 'non_eu_vat_evidence'`,
      ]);
    }
    expect(forked).toBeGreaterThan(0);
    expect(adminSql(`SELECT pg_get_functiondef('${FN}'::regprocedure)`)).toBe(original);
    expect(fnAttributes()).toBe(attributes);
    expect(chainTriggers()).toBe(TRIGGERS);
    expect(
      adminSql(`SELECT record_sha256 FROM compliance.chain_head WHERE table_name = 'non_eu_vat_evidence'`),
    ).toBe(head0);
    // the chains verify again after the cleanup
    const { digester } = await settlementStoreFor(h);
    for (const report of await verifyComplianceChains(h.runtime.commerce.compliance, digester))
      expect(report.ok, JSON.stringify(report)).toBe(true);
  }, 600_000);
});
