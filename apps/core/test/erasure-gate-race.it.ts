import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { KyselyIdentityStore } from '../src/modules/identity/index.js';
import { commerceCleanupHook, commerceErasureGate } from '../src/modules/commerce/index.js';
import type { VatEvidenceRecord } from '../src/modules/compliance/index.js';
import { runTx } from '@prometheus/db';
import { call, openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('[R-9][U-2][M-A exit gate] the erasure gate is atomic with the delete', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;
  const store = () => new KyselyIdentityStore(db(), createUuidV7Generator(systemClock));

  const rejected = (): VatEvidenceRecord => ({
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
    outcome: 'REJECTED',
    clientIp: '203.0.113.9',
    createdAt: new Date(),
  });

  const applicantExists = async (id: string) =>
    (await db().selectFrom('identity.applicant').select('id').where('id', '=', id).executeTakeFirst()) !==
    undefined;
  const evidenceExists = async (id: string) =>
    (await sql`SELECT 1 FROM compliance.non_eu_vat_evidence WHERE id = ${id}::uuid`.execute(db())).rows
      .length > 0;
  const linkExists = async (id: string) =>
    (
      await sql`SELECT 1 FROM compliance.applicant_vat_evidence_link WHERE evidence_id = ${id}::uuid`.execute(
        db(),
      )
    ).rows.length > 0;
  const nullApplicantOrdersSince = async (since: Date) =>
    Number(
      (
        await sql<{ n: string }>`SELECT count(*) AS n FROM commerce."order"
         WHERE applicant_id IS NULL AND created_at >= ${since}`.execute(db())
      ).rows[0]?.n,
    );

  it('[deterministic] the gate inside the transaction refuses a row that appeared after the early hook passed', async () => {
    const s = await c.buyer('gate-det');
    await commerceCleanupHook({ db: db() }).run(s.applicantId); // the early check passes: no history yet
    const ev = rejected();
    expect(await h.runtime.commerce.compliance.appendRejectedGate(s.applicantId, null, ev)).toBe('WRITTEN');
    await expect(store().deleteAccount(s.applicantId, [commerceErasureGate()])).rejects.toMatchObject({
      code: 'ACCOUNT_DELETE_DEFERRED_TO_M_C',
    });
    expect(await applicantExists(s.applicantId)).toBe(true);
    expect(await linkExists(ev.id)).toBe(true);
  });

  it('[control] the check kept OUTSIDE the transaction (no in-transaction gate) lets the same interleaving orphan the evidence', async () => {
    const s = await c.buyer('gate-control');
    await commerceCleanupHook({ db: db() }).run(s.applicantId);
    const ev = rejected();
    expect(await h.runtime.commerce.compliance.appendRejectedGate(s.applicantId, null, ev)).toBe('WRITTEN');
    expect(await store().deleteAccount(s.applicantId, [])).toBe(true);
    expect(await applicantExists(s.applicantId)).toBe(false);
    expect(await evidenceExists(ev.id)).toBe(true); // the evidence survives ...
    expect(await linkExists(ev.id)).toBe(false); // ... with its link cascaded away: it can never be redacted
  });

  it('[race x40] DELETE /account vs POST /orders and vs appendRejectedGate(orderId=null): never an orphan', async () => {
    const since = new Date(Date.now() - 1000);
    const outcomes = { orderWon: 0, deleteWon: 0, evidenceWon: 0, evidenceGone: 0 };
    for (let round = 0; round < 40; round++) {
      const s = await c.buyer(`gate-race-${round}`);
      const q = await c.quoteOk(s, [cat.t2, cat.t3]);
      const ev = rejected();
      const jitter = () => sleep(Math.floor(Math.random() * 25));
      const [ord, del, evi] = await Promise.all([
        jitter().then(() => c.order(s, q['quote_id'])),
        jitter().then(() =>
          call(h, 'DELETE', '/api/v1/account', { token: s.accessToken, body: { confirm: true } }),
        ),
        jitter().then(() => h.runtime.commerce.compliance.appendRejectedGate(s.applicantId, null, ev)),
      ]);
      const exists = await applicantExists(s.applicantId);
      if (del.status === 204 || del.status === 200) {
        expect(exists, 'a 2xx delete removed the applicant').toBe(false);
        // nothing of commerce history may have survived the delete
        expect(ord.status, 'the order cannot have been created').not.toBe(201);
        expect(evi, 'evidence cannot have been written').toBe('APPLICANT_GONE');
        expect(await evidenceExists(ev.id)).toBe(false);
        outcomes.deleteWon++;
      } else {
        expect(del.status, JSON.stringify(del.body)).toBe(503);
        expect(del.body['code']).toBe('ACCOUNT_DELETE_DEFERRED_TO_M_C');
        expect(exists).toBe(true);
        if (ord.status === 201) outcomes.orderWon++;
        if (evi === 'WRITTEN') {
          expect(await linkExists(ev.id)).toBe(true);
          outcomes.evidenceWon++;
        }
      }
      if (evi === 'APPLICANT_GONE') outcomes.evidenceGone++;
      if (evi === 'WRITTEN') expect(await linkExists(ev.id)).toBe(exists);
    }
    expect(await nullApplicantOrdersSince(since)).toBe(0);
    // the run is not vacuous: someone won every round
    expect(outcomes.deleteWon + outcomes.orderWon + outcomes.evidenceWon).toBeGreaterThan(0);
    process.stdout.write(`erasure race outcomes ${JSON.stringify(outcomes)}\n`);
  });

  it('[M-12] the REJECTED gate through an order takes L1 (applicant) BEFORE L2 (order): it holds L1 while it waits for L2', async () => {
    const s = await c.buyer('gate-lock-order');
    const { orderId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    let held!: () => void;
    const heldP = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const releaseP = new Promise<void>((r) => (release = r));
    // another writer (T-PAID shape) owns L2 of the order
    const holder = runTx(db(), 'DEFAULT', async (trx) => {
      await sql`SELECT 1 FROM commerce."order" WHERE id = ${orderId}::uuid FOR UPDATE`.execute(trx);
      held();
      await releaseP;
    });
    await heldP;
    const ev = { ...rejected(), orderId };
    const gate = h.runtime.commerce.compliance.appendRejectedGate(s.applicantId, orderId, ev);
    await sleep(400);
    // the gate is parked on L2 and already owns L1: a strong lock on the applicant row cannot be had
    await expect(
      runTx(db(), 'DEFAULT', (trx) =>
        sql`SELECT id FROM identity.applicant WHERE id = ${s.applicantId}::uuid FOR UPDATE NOWAIT`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ failure: 'LOCK_TIMEOUT' }); // 55P03 as the wrapper classifies it
    release();
    await holder;
    expect(await gate).toBe('WRITTEN');
  });
});
