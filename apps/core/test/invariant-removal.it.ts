import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as LockSet from '../src/modules/commerce/infra/lock-set.js';
import type * as Locks from '../src/modules/commerce/infra/locks.js';
import { sql } from 'kysely';
import { runTx } from '@prometheus/db';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/** Switches of the lock-removal controls (consult item 8): a removed lock is a no-op that still reports success. */
const removed = vi.hoisted(() => ({ l1: false }));
vi.mock('../src/modules/commerce/infra/locks.js', async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  return {
    ...real,
    lockApplicant: (...a: Parameters<typeof real.lockApplicant>) =>
      removed.l1 ? Promise.resolve(true) : real.lockApplicant(...a),
    lockApplicantAndOrder: async (trx: Parameters<typeof real.lockApplicantAndOrder>[0], orderId: string) => {
      if (!removed.l1) return real.lockApplicantAndOrder(trx, orderId);
      // L1 removed, L2 kept: only the order row is locked
      const o = await trx
        .selectFrom('commerce.order')
        .select('id')
        .where('id', '=', orderId)
        .forUpdate()
        .executeTakeFirst();
      return o !== undefined;
    },
  };
});

/** The H6 lock-set primitive of L1: removed means "recorded as held, never actually locked" (the tracer stays informed). */
vi.mock('../src/modules/commerce/infra/lock-set.js', async (importOriginal) => {
  const real = await importOriginal<typeof LockSet>();
  return {
    ...real,
    lockApplicantsAsc: (...a: Parameters<typeof real.lockApplicantsAsc>) => {
      if (!removed.l1) return real.lockApplicantsAsc(...a);
      const out = new Set(a[1]);
      for (const id of out) real.recordL1(a[0], id);
      return Promise.resolve(out);
    },
  };
});

/**
 * [T4-G5][consult item 8] CAP: the per-applicant season promo cap (EUR 150 = 7 rewards of EUR 20). Every writer of a
 * PROMO root runs inside T-PAID, hence inside L0; the cap read (`seasonPromoRootsIn`) and the root insert are two
 * statements, so L0 is the ONLY owner (the order-applicant lock L1 locks the REFEREE, not the referrer, and no other
 * writer creates a promo root). Controls: L1 removed alone -> still holds; L0 removed -> breaks.
 */
describe('[T4-G5][CAP] season promo cap is owned by L0', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    removed.l1 = false;
    await h?.close();
  });
  const c = commerceIt(() => h);
  const db = () => h.runtime.db;

  const rootsFor = async (referrerId: string): Promise<bigint> =>
    BigInt(
      (
        await sql<{ n: string }>`SELECT coalesce(sum(amount_eur_cents), 0) AS n FROM commerce.credit_ledger
          WHERE applicant_id = ${referrerId}::uuid AND credit_type = 'PROMO_CREDIT' AND root_id = id`.execute(
          db(),
        )
      ).rows[0]?.n ?? '0',
    );

  /** One referrer, `n` referees whose orders (each carrying the referrer's code) succeed together; returns the root total. */
  const round = async (n: number): Promise<bigint> => {
    const referrer = await c.buyer(`cap-ref-${randomUUID().slice(0, 6)}`);
    const code = `REF${randomUUID().slice(0, 8).toUpperCase()}`;
    await db()
      .insertInto('commerce.promo_code')
      .values({ code, kind: 'PEER_REFERRAL', owner_applicant_id: referrer.applicantId })
      .execute();
    const orders = await Promise.all(
      Array.from({ length: n }, async (_, i) => {
        const s = await c.buyer(`cap-e-${i}-${randomUUID().slice(0, 4)}`);
        const q = await c.quoteOk(s, [cat.t2, cat.t3], code);
        const o = await c.order(s, q['quote_id']);
        expect(o.status, JSON.stringify(o.body)).toBe(201);
        const row = await c.orderRow(String(o.body['order_id']));
        return row.provider_payment_intent_id ?? '';
      }),
    );
    for (const pi of orders) c.fake().confirm(pi, { outcome: 'succeeded' });
    await Promise.all(orders.map((pi) => c.webhook(c.fake().signedEvent('payment_intent.succeeded', pi))));
    await c.settle();
    return rootsFor(referrer.applicantId);
  };

  it('with every lock: never above EUR 150, and the cap is actually reached (7 x EUR 20)', async () => {
    const total = await round(10);
    expect(total).toBeLessThanOrEqual(15000n);
    expect(total).toBe(14000n);
  }, 240_000);

  it('L1 removed alone: still holds (L0 owns the cap)', async () => {
    removed.l1 = true;
    try {
      expect(await round(10)).toBe(14000n);
    } finally {
      removed.l1 = false;
    }
  }, 240_000);

  it('control: L0 (and L1) removed from the driver: the cap breaks in at least one round', async () => {
    removed.l1 = true;
    const noL0 = vi
      .spyOn(h.runtime.commerce.runner, 'driver')
      .mockImplementation((_priority, work) => runTx(db(), 'DEFAULT', work));
    let worst = 0n;
    try {
      for (let r = 0; r < 4 && worst <= 15000n; r += 1) {
        const total = await round(10);
        if (total > worst) worst = total;
      }
    } finally {
      noL0.mockRestore();
      removed.l1 = false;
    }
    expect(worst).toBeGreaterThan(15000n);
  }, 600_000);
});

/**
 * [T4-G5][consult-4 TQ1] Static owner table of the lock levels L3..L9 (their removal ITs: invariant-removal-mb.it.ts): for each
 * level, the DATABASE-side owner that still holds the invariant when the lock is gone. Every named constraint, index
 * or trigger must exist in the catalog, and every named CAS must still be in the source. A level with nothing here
 * would have no second owner and would need its own removal IT in M-A (none does: L9's payout CAS was added for it).
 */
describe('[T4-G5][owner table L3..L9] every deferred lock level has a named DB-side or CAS owner', () => {
  type CatalogOwner = { readonly kind: 'constraint' | 'index' | 'trigger'; readonly name: string };
  type CasOwner = { readonly file: string; readonly needle: string };
  const OWNERS: ReadonlyArray<{
    readonly level: string;
    readonly what: string;
    readonly catalog: readonly CatalogOwner[];
    readonly cas: readonly CasOwner[];
  }> = [
    {
      level: 'L3',
      what: 'commerce.parent_pay_link: one ACTIVE link per order, unique token, consume only while ACTIVE',
      catalog: [
        { kind: 'index', name: 'idx_parent_link_one_active' },
        { kind: 'constraint', name: 'parent_pay_link_token_sha256_key' },
        { kind: 'constraint', name: 'parent_pay_link_status_check' },
      ],
      cas: [{ file: 'src/modules/commerce/infra/kysely-order-store.ts', needle: "link.status !== 'ACTIVE'" }],
    },
    {
      level: 'L4',
      what: 'apps.application: one application per order item; the swap closes the old one by CAS (M-B removal ITs: invariant-removal-mb.it.ts)',
      catalog: [
        { kind: 'constraint', name: 'application_order_item_id_key' },
        { kind: 'constraint', name: 'application_status_check' },
      ],
      cas: [
        {
          file: 'src/modules/apps/infra/kysely-apps-store.ts',
          needle: ".where('status', 'in', [...SWAPPABLE_STATUSES])",
        },
      ],
    },
    {
      level: 'L5',
      what: 'commerce.order_item: refund / promo-backing bounds and the item status machine are row CHECKs',
      catalog: [
        { kind: 'constraint', name: 'chk_refunded_le_entitled' },
        { kind: 'constraint', name: 'chk_promo_backed_bounds' },
        { kind: 'constraint', name: 'order_item_item_status_check' },
      ],
      cas: [
        { file: 'src/modules/commerce/infra/swap-guards.ts', needle: ".where('item_status', '=', 'ACTIVE')" },
      ],
    },
    {
      level: 'L6',
      what: 'commerce.settlement_obligation: unique dedupe key + the attempts fence on every write',
      catalog: [
        { kind: 'constraint', name: 'settlement_obligation_dedupe_key_key' },
        { kind: 'constraint', name: 'settlement_obligation_status_check' },
        { kind: 'trigger', name: 'trg_obligation_ops_res_guard' },
      ],
      cas: [
        {
          file: 'src/modules/commerce/infra/obligation-store.ts',
          needle: ".where('attempts', '=', claimed.mine)",
        },
      ],
    },
    {
      level: 'L7',
      what: 'apps.due_timer: unique dedupe key; a double fire is absorbed by the idempotent handler + obligation dedupe',
      catalog: [
        { kind: 'constraint', name: 'due_timer_dedupe_key_key' },
        { kind: 'constraint', name: 'settlement_obligation_dedupe_key_key' },
      ],
      cas: [{ file: 'src/modules/apps/infra/kysely-apps-store.ts', needle: "'fired_at', 'is', null" }],
    },
    {
      level: 'L8',
      what: 'commerce.credit_ledger heads: each row superseded / split at most once; terminal states are frozen',
      catalog: [
        { kind: 'constraint', name: 'credit_ledger_supersedes_id_key' },
        { kind: 'constraint', name: 'credit_ledger_split_from_id_key' },
        { kind: 'trigger', name: 'trg_credit_before_insert' },
        { kind: 'trigger', name: 'trg_credit_ledger_no_mut' },
      ],
      cas: [],
    },
    {
      level: 'L9',
      what: 'payout / fraud / quota: one payout per referee order, fraud signal keyed by applicant, voice-seconds cap',
      catalog: [
        { kind: 'constraint', name: 'cac_payout_referee_order_id_key' },
        { kind: 'constraint', name: 'cac_payout_status_check' },
        { kind: 'constraint', name: 'fraud_identity_signal_pkey' },
        { kind: 'constraint', name: 'chk_voice_seconds_cap' },
        { kind: 'trigger', name: 'trg_cac_payout_guard_status' },
        { kind: 'trigger', name: 'trg_cac_payout_guard_insert' },
      ],
      cas: [
        {
          file: 'src/modules/commerce/infra/credit-ledger.ts',
          needle: ".where('status', '=', from)",
        },
        { file: 'src/modules/commerce/infra/settlement-store.ts', needle: "'PENDING_VEST'" },
      ],
    },
  ];

  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
  });
  afterAll(async () => {
    await h?.close();
  });

  const exists = async ({ kind, name }: CatalogOwner): Promise<boolean> => {
    const q =
      kind === 'constraint'
        ? sql<{ n: string }>`SELECT count(*) AS n FROM pg_constraint WHERE conname = ${name}`
        : kind === 'index'
          ? sql<{ n: string }>`SELECT count(*) AS n FROM pg_indexes WHERE indexname = ${name}`
          : sql<{
              n: string;
            }>`SELECT count(*) AS n FROM pg_trigger WHERE tgname = ${name} AND NOT tgisinternal`;
    return Number((await q.execute(h.runtime.db)).rows[0]?.n) > 0;
  };

  for (const row of OWNERS) {
    it(`${row.level}: ${row.what}`, async () => {
      expect(row.catalog.length + row.cas.length, `${row.level} has no named second owner`).toBeGreaterThan(
        0,
      );
      for (const o of row.catalog) expect(await exists(o), `${row.level} ${o.kind} ${o.name}`).toBe(true);
      for (const o of row.cas) {
        const text = readFileSync(fileURLToPath(new URL(`../${o.file}`, import.meta.url)), 'utf8');
        expect(text.includes(o.needle), `${row.level} CAS ${o.needle} in ${o.file}`).toBe(true);
      }
    });
  }
});
