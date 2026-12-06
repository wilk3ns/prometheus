import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql, type Transaction } from 'kysely';
import { runTx, type DB } from '@prometheus/db';
import type * as Locks from '../src/modules/commerce/infra/locks.js';
import type * as ApplicantLock from '../src/modules/compliance/infra/applicant-lock.js';
import { SettlementStore } from '../src/modules/commerce/index.js';
import { verifyComplianceChains, type VatEvidenceRecord } from '../src/modules/compliance/index.js';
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
const removed = vi.hoisted(() => ({ evidenceL1: false, l2: false }));
/**
 * A hook run by the REAL D3b right after it took L1 FOR UPDATE (it is the first statement of the "lock every order" step
 * of `lockAllOrdersOf`), inside D3b's own transaction: the ERASE tests use it to set the erasure flag where only D3b can
 * see it and to hold L1 while a gate writer arrives.
 */
const afterL1 = vi.hoisted(() => ({ run: undefined as undefined | ((trx: unknown) => Promise<void>) }));

vi.mock('../src/modules/commerce/infra/locks.js', async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  return {
    ...real,
    lockAllOrdersOf: async (...a: Parameters<typeof real.lockAllOrdersOf>) => {
      await afterL1.run?.(a[0]);
      return real.lockAllOrdersOf(...a);
    },
    lockOrder: (...a: Parameters<typeof real.lockOrder>) =>
      removed.l2
        ? a[0].selectFrom('commerce.order').select('status').where('id', '=', a[1]).executeTakeFirst()
        : real.lockOrder(...a),
  };
});

vi.mock('../src/modules/compliance/infra/applicant-lock.js', async (importOriginal) => {
  const real = await importOriginal<typeof ApplicantLock>();
  return {
    ...real,
    lockLiveApplicant: async (...a: Parameters<typeof real.lockLiveApplicant>) => {
      if (!removed.evidenceL1) return real.lockLiveApplicant(...a);
      // L1 removed, the liveness check kept: the same predicate without `FOR NO KEY UPDATE`
      const [trx, applicantId] = a;
      const r = await sql<{ id: string }>`SELECT id FROM identity.applicant
        WHERE id = ${applicantId}::uuid AND deletion_requested_at IS NULL`.execute(trx);
      return r.rows.length > 0;
    },
  };
});

describe('[T4-G5][consult-4 TQ1] lock removal breaks the invariant (or a named second owner holds it)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    removed.evidenceL1 = false;
    removed.l2 = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  const rejected = (orderId: string | null): VatEvidenceRecord => ({
    id: randomUUID(),
    orderId,
    attemptId: randomUUID(),
    ipCountry: 'AZ',
    cardBinCountry: null,
    declaredResidency: 'AZ',
    vpnDetected: false,
    asn: null,
    fxRateSource: 'ECB',
    fxRate: '1.8800',
    outcome: 'REJECTED',
    clientIp: '203.0.113.9',
    createdAt: new Date(),
  });

  // ---- ERASE: L1 on the REJECTED-gate path vs D3b ------------------------------------------------------------

  /**
   * The REAL D3b (`eraser.finalize`: L0 -> L1 FOR UPDATE -> every order -> predicate -> credits -> redaction -> order
   * anonymisation). Test doubles, both inside D3b's own transaction: the erasure flag is set (and `holdMs` waited) right
   * after L1, where only D3b can see it, so a gate writer that does not take L1 still reads "no erasure"; and identity's
   * last step (the cascade) is replaced by a no-op so the applicant survives and the evidence link stays observable.
   */
  const d3b = async (applicantId: string, holdMs: number, onLocked: () => void): Promise<void> => {
    afterL1.run = async (trx) => {
      const t = trx as Transaction<DB>;
      await sql`UPDATE identity.applicant
                   SET deletion_requested_at = now(), first_deletion_requested_at = coalesce(first_deletion_requested_at, now())
                 WHERE id = ${applicantId}::uuid`.execute(t);
      onLocked();
      if (holdMs > 0) await sql`SELECT pg_sleep(${holdMs / 1000})`.execute(t);
    };
    try {
      await h.runtime.commerce.eraser.finalize(applicantId, () => Promise.resolve(true));
    } finally {
      afterL1.run = undefined;
    }
  };

  const unredactedFor = async (applicantId: string): Promise<number> =>
    Number(
      (
        await sql<{ n: string }>`SELECT count(*) AS n FROM compliance.applicant_vat_evidence_link l
          JOIN compliance.non_eu_vat_evidence e ON e.id = l.evidence_id
         WHERE l.applicant_id = ${applicantId}::uuid AND e.redacted_at IS NULL`.execute(db())
      ).rows[0]?.n,
    );

  /** One erasure racing one REJECTED write; the gate arrives while D3b holds L1. */
  const eraseRound = async (tag: string): Promise<{ outcome: string; unredacted: number }> => {
    const s = await c.buyer(tag);
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => (locked = r));
    const erase = d3b(s.applicantId, 500, locked);
    await lockedP;
    await sleep(100);
    const outcome = await h.runtime.commerce.compliance.appendRejectedGate(
      s.applicantId,
      null,
      rejected(null),
    );
    await erase;
    // a late redaction pass (what the account-delete worker repeats) must not be what saves the invariant
    return { outcome, unredacted: await unredactedFor(s.applicantId) };
  };

  it('[ERASE] with L1: the gate waits for D3b and writes nothing (APPLICANT_GONE); no unredacted evidence remains', async () => {
    const r = await eraseRound(`erase-real-${randomUUID().slice(0, 6)}`);
    expect(r).toEqual({ outcome: 'APPLICANT_GONE', unredacted: 0 });
  });

  it('[ERASE] control: L1 removed from the REJECTED gate -> unredacted evidence for an erased applicant (breaks)', async () => {
    removed.evidenceL1 = true;
    try {
      const r = await eraseRound(`erase-mutant-${randomUUID().slice(0, 6)}`);
      expect(r.outcome).toBe('WRITTEN');
      expect(r.unredacted).toBe(1);
    } finally {
      removed.evidenceL1 = false;
    }
  });

  it('[ERASE] with L1, 12 unsynchronised rounds (random arrival): never unredacted evidence', async () => {
    for (let i = 0; i < 12; i += 1) {
      const s = await c.buyer(`erase-rnd-${i}-${randomUUID().slice(0, 4)}`);
      const gate = (async () => {
        await sleep(Math.random() * 40);
        return h.runtime.commerce.compliance.appendRejectedGate(s.applicantId, null, rejected(null));
      })();
      await Promise.all([d3b(s.applicantId, 30, () => undefined), gate]);
      expect(await unredactedFor(s.applicantId), `round ${i}`).toBe(0);
    }
  }, 120_000);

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

  // ---- L10: the chain advisory lock + chain_head row lock (SQL trigger) vs RVE + REJECTED -----------------------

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
  const created = { orderIds: [] as string[], rejectedIds: [] as string[] };

  /** `n` RECORD_VAT_EVIDENCE writers and `n` REJECTED writers, all inside the same instant. */
  const chainRound = async (n: number) => {
    const { store } = await settlementStoreFor(h);
    const claims = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const s = await c.buyer(`l10-${i}-${randomUUID().slice(0, 4)}`);
        const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
        created.orderIds.push(orderId);
        return (await openRveObligation(h, orderId)).claim();
      }),
    );
    const gates = await Promise.all(
      Array.from(
        { length: n },
        async (_, i) => (await c.buyer(`l10g-${i}-${randomUUID().slice(0, 4)}`)).applicantId,
      ),
    );
    await Promise.all([
      ...claims.map((cl) => store.recordVatEvidence(cl)),
      ...gates.map((a) => {
        const ev = rejected(null);
        created.rejectedIds.push(ev.id);
        return h.runtime.commerce.compliance.appendRejectedGate(a, null, ev);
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

  it('[L10] with the lock pair: 25 rounds of RVE + REJECTED concurrency never fork the chain, and it verifies', async () => {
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
    const createdBefore = { orders: created.orderIds.length, rejected: created.rejectedIds.length };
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
      const rejectedIds = created.rejectedIds.slice(createdBefore.rejected);
      const ids = (xs: readonly string[]) => (xs.length === 0 ? "''" : xs.map((x) => `'${x}'`).join(','));
      const evidence = `SELECT id FROM compliance.non_eu_vat_evidence WHERE order_id IN (${ids(orderIds)}) OR id IN (${ids(rejectedIds)})`;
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
