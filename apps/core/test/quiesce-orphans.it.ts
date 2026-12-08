import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { call, completedAccount, openHarness, type Harness } from './support/core-it.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G5][consult-4 Q9] The root cause of the flaky `/pay/resolve` and `[M-6]` ITs in a full run: timers and obligations
 * that EARLIER files left behind (past `run_at`, owned by a harness and a fake Stripe that no longer exist) fill the WF-21
 * sweep batch (100, ordered by `run_at`) ahead of the file's own timers. This is LATENCY (starvation by a backlog that
 * converges after more sweeps), never a wrong terminal state: the control below proves it by sweeping again.
 * The fix is test hygiene only (`openHarness` quiesces the backlog once per file); no product code changed.
 */
const ORPHANS = 150;

/** Seeds one backlog and returns its marker (every row of the run carries it in its dedupe key). */
const seedOrphans = (): string => {
  const MARK = `orphan-${randomUUID().slice(0, 8)}:`;
  adminSql(`
    INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at)
    SELECT gen_random_uuid(), 'ORDER_PAYMENT_WINDOW', '${MARK}' || gen_random_uuid(), gen_random_uuid(), '{}', now() - interval '3 hours'
      FROM generate_series(1, ${ORPHANS - 10});
    INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, payment_intent_id, reason_code)
    SELECT gen_random_uuid(), '${MARK}ob-' || gen_random_uuid(), 'CANCEL_INTENT', 'pi_gone_' || g, 'FOREIGN_INTENT'
      FROM generate_series(1, 10) g;
    INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at)
    SELECT gen_random_uuid(), 'COMMERCE_DRIVE', 'drive:' || id, id, '{}', now() - interval '2 hours'
      FROM commerce.settlement_obligation WHERE dedupe_key LIKE '${MARK}ob-%'`);
  return MARK;
};

// the control runs FIRST: the quiesce is once per file, and only the first harness of a file may skip or run it
describe('[T4-G5][Q9] first openHarness of a file quiesces foreign due work', () => {
  let h: Harness | undefined;
  let cat: Catalog;
  beforeEach(() => {
    h = undefined;
  });
  afterEach(async () => {
    await h?.close();
  });

  const claimable = async (harness: Harness, MARK: string) => {
    const timers = await sql<{ n: string }>`SELECT count(*) AS n FROM apps.due_timer
      WHERE (dedupe_key LIKE ${`${MARK}%`} OR dedupe_key IN
              (SELECT 'drive:' || id FROM commerce.settlement_obligation WHERE dedupe_key LIKE ${`${MARK}ob-%`}))
        AND fired_at IS NULL AND cancelled_at IS NULL AND run_at <= now()`.execute(harness.runtime.db);
    const obligations = await sql<{ n: string }>`SELECT count(*) AS n FROM commerce.settlement_obligation
      WHERE dedupe_key LIKE ${`${MARK}ob-%`} AND status IN ('PENDING', 'VENDOR_PENDING')`.execute(
      harness.runtime.db,
    );
    return { timers: Number(timers.rows[0]?.n), obligations: Number(obligations.rows[0]?.n) };
  };

  /** The `/pay/resolve` scenario's time-travel half: a parent link that expires 24 h later is swept ONCE. */
  const linkExpiryAfterOneSweep = async (c: ReturnType<typeof commerceIt>, harness: Harness, tag: string) => {
    const s = await completedAccount(harness, tag);
    const q = await c.quoteOk(s, [cat.t1, cat.t3]);
    const r = await call(harness, 'POST', '/api/v1/orders/parent-link', {
      token: s.accessToken,
      idem: true,
      body: { quote_id: q['quote_id'] },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const orderId = String(r.body['order_id']);
    await c.timeTravel(25);
    return { c, orderId };
  };

  it('control: quiesce disabled -> ONE sweep leaves the order open (backlog starvation); more sweeps converge (latency, not wrong state)', async () => {
    const mark = seedOrphans();
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
      undefined,
      { quiesceOrphans: false },
    );
    expect((await claimable(h, mark)).timers).toBeGreaterThan(100);
    cat = await seedCatalog(randomUUID().slice(0, 6));
    const harness = h;
    const c = commerceIt(() => harness);
    const { orderId } = await linkExpiryAfterOneSweep(c, harness, 'q9-control');
    const afterOne = await c.orderRow(orderId);
    expect(afterOne.status, 'the single sweep is starved by the backlog').not.toBe('CANCELLED');
    // the state it is in is the LEGAL pre-expiry state, and it converges once the backlog drains
    expect(['PENDING_PARENT', 'PENDING_PAYMENT']).toContain(afterOne.status);
    for (let i = 0; i < 5 && (await c.orderRow(orderId)).status !== 'CANCELLED'; i += 1)
      await c.timeTravel(25);
    const done = await c.orderRow(orderId);
    expect(done.status).toBe('CANCELLED');
    expect(done.close_reason).toBe('LINK_EXPIRED');
  }, 120_000);

  it('seeded foreign timers + obligations: zero claimable orphans after openHarness, and the scenario passes', async () => {
    const mark = seedOrphans();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    expect(await claimable(h, mark)).toEqual({ timers: 0, obligations: 0 });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    const harness = h;
    const c = commerceIt(() => harness);
    const { orderId } = await linkExpiryAfterOneSweep(c, harness, 'q9-real');
    const order = await c.orderRow(orderId);
    expect(order.status).toBe('CANCELLED');
    expect(order.close_reason).toBe('LINK_EXPIRED');
  });
});
