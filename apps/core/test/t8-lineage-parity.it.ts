import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAsMigratorCli, type Database } from '@prometheus/db';
import { adminSql, itConnection, withSuperuserSessions } from '@prometheus/db/testing';
import { parseLegs } from '../src/modules/commerce/domain/swap-legs.js';
import { lineageDisputedIn } from '../src/modules/commerce/infra/lineage.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { ENSURE_TESTKIT_APPROVER_SQL, TESTKIT_APPROVER } from './support/refund-release.js';

/**
 * [reviewer R3 M-6] Two rules exist twice, in TypeScript and in the SQL of `commerce.api_unlock_dispute_swap` (migration 0034, its leg predicate corrected by 0037; the ops-api login cannot run the TS):
 *   1. "the lineage is disputed": `lineageDisputedIn` (infra/lineage.ts) and the check at the end of the definer;
 *   2. the legs parser: `parseLegs` (domain/swap-legs.ts) and the loop at the top of the definer (fail-closed: one malformed leg = nothing to unlock).
 * Both are driven over one table of states. The expected value of each row is written here from the rule's definition, never taken from either implementation, so a change to one of them
 * (or to the table) turns exactly one of the two checks red.
 */
const DISPUTE_STATUSES = [
  null,
  'needs_response',
  'under_review',
  'warning_needs_response',
  'warning_under_review',
  'warning_closed',
  'won',
  'lost',
] as const;

/** The rule, from `lineage.ts` doc: any other dispute locks, unless it is a warning_closed inquiry or a first-seen won (activated or already unlocked rows excepted below). */
const disputedRaw = (o: {
  orderStatus: string;
  dispute: (typeof DISPUTE_STATUSES)[number];
  activated: boolean;
  unlocked: boolean;
}): boolean =>
  o.orderStatus === 'DISPUTED' ||
  o.dispute === null ||
  ['needs_response', 'under_review', 'warning_needs_response', 'warning_under_review', 'lost'].includes(
    o.dispute,
  ) ||
  (o.dispute === 'won' && o.activated && !o.unlocked);

/** The definer first stamps every `won` + activated + not-yet-unlocked row of the lineage, THEN asks the same question. */
const unlocksOnItsOwn = (o: {
  dispute: (typeof DISPUTE_STATUSES)[number];
  activated: boolean;
  unlocked: boolean;
}): boolean => o.dispute === 'won' && o.activated && !o.unlocked;

describe('[R3 M-6] the "lineage is disputed" predicate: TypeScript and SQL answer the same table', () => {
  const fx = new M3Fixtures();
  let clock: string;
  let migrator: Database;

  beforeAll(async () => {
    clock = fileClock();
    adminSql(ENSURE_TESTKIT_APPROVER_SQL);
    const conn = itConnection('app_core');
    migrator = await connectAsMigratorCli({
      host: conn.host,
      port: conn.port,
      database: conn.database,
      user: 'migrator_local',
      password: process.env['MIGRATOR_LOCAL_PASSWORD'] ?? (await localMigratorPassword()),
      applicationName: 'it-lineage-parity',
    });
  });
  afterAll(async () => {
    await migrator?.destroy();
    retireStateSince(clock);
  });

  async function sqlVerdict(applicationId: string): Promise<{ stillOpen: boolean; cleared?: number }> {
    return withSuperuserSessions(1, async ([s]) => {
      await s?.query('BEGIN');
      try {
        await s?.query('SELECT pg_advisory_xact_lock(7401, 1)');
        const rows = await s?.query<{ cleared: number }>(
          `SELECT commerce.api_unlock_dispute_swap('${TESTKIT_APPROVER}'::uuid, '${applicationId}'::uuid) AS cleared`,
        );
        return { stillOpen: false, cleared: rows?.[0]?.cleared ?? -1 };
      } catch (error) {
        if (error instanceof Error && error.message.includes('DISPUTE_STILL_OPEN'))
          return { stillOpen: true };
        throw error;
      } finally {
        await s?.query('ROLLBACK');
      }
    });
  }

  const cases = ['PAID', 'DISPUTED'].flatMap((orderStatus) =>
    DISPUTE_STATUSES.flatMap((dispute) =>
      [false, true].flatMap((activated) =>
        [false, true].map((unlocked) => ({ orderStatus, dispute, activated, unlocked })),
      ),
    ),
  );

  it(`every one of the ${String(cases.length)} states: lineageDisputedIn is the table's raw answer, the definer's verdict is the table's answer after its own unlock`, async () => {
    expect(cases).toHaveLength(64);
    const wrong: string[] = [];
    for (const c of cases) {
      const s = fx.student();
      const app = fx.application(s.id);
      if (c.orderStatus !== 'PAID')
        adminSql(
          `SET session_replication_role = replica; UPDATE commerce."order" SET status = '${c.orderStatus}' WHERE id = '${app.orderId}'`,
        );
      const id = randomUUID();
      adminSql(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at, swap_unlocked_at)
           VALUES ('${id}', 'dispute:${id}', 'DISPUTE', '${app.orderId}', 'IT_PARITY', 'SUCCEEDED', ${c.dispute === null ? 'NULL' : `'${c.dispute}'`},
                   ${c.activated ? 'now()' : 'NULL'}, ${c.unlocked ? 'now()' : 'NULL'})`,
      );
      const label = JSON.stringify(c);
      const ts = await lineageDisputedIn(migrator, { orderIds: [app.orderId], paymentIntentIds: [] });
      if (ts !== disputedRaw(c)) wrong.push(`TS ${label}: got ${String(ts)}`);
      // the definer asks its question only once it has stamped something (it returns 0 before that), so every probe carries one stampable `won` row of its own
      const trigger = randomUUID();
      adminSql(
        `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
           VALUES ('${trigger}', 'dispute:${trigger}', 'DISPUTE', '${app.orderId}', 'IT_PARITY_TRIGGER', 'SUCCEEDED', 'won', now())`,
      );
      const verdict = await sqlVerdict(app.id);
      const afterUnlock = disputedRaw({ ...c, unlocked: c.unlocked || unlocksOnItsOwn(c) });
      if (verdict.stillOpen !== afterUnlock)
        wrong.push(`SQL ${label}: stillOpen=${String(verdict.stillOpen)}`);
      if (!verdict.stillOpen && verdict.cleared !== (unlocksOnItsOwn(c) ? 2 : 1))
        wrong.push(`SQL ${label}: cleared=${String(verdict.cleared)}`);
    }
    expect(wrong).toEqual([]);
  }, 600_000);

  it('CONTROL: the table is not vacuous (both answers occur, and the unlock really changes one row of it)', () => {
    expect(cases.filter((c) => disputedRaw(c)).length).toBeGreaterThan(10);
    expect(cases.filter((c) => !disputedRaw(c)).length).toBeGreaterThan(5);
    expect(cases.filter((c) => unlocksOnItsOwn(c) && c.orderStatus === 'PAID')).toHaveLength(1);
  });

  it('FAILING CONTROL: a predicate that forgets the activated-and-locked `won` row disagrees with the table (the check can go red)', async () => {
    const s = fx.student();
    const app = fx.application(s.id);
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
         VALUES ('${id}', 'dispute:${id}', 'DISPUTE', '${app.orderId}', 'IT_PARITY', 'SUCCEEDED', 'won', now())`,
    );
    const real = await lineageDisputedIn(migrator, { orderIds: [app.orderId], paymentIntentIds: [] });
    const mutant = (
      await sql<{ disputed: boolean }>`
        SELECT EXISTS (SELECT 1 FROM commerce.settlement_obligation so WHERE so.order_id = ${app.orderId}::uuid AND so.kind = 'DISPUTE'
                         AND (so.dispute_status IS NULL OR so.dispute_status IN ('needs_response','under_review','warning_needs_response','warning_under_review','lost'))) AS disputed`.execute(
        migrator,
      )
    ).rows[0]?.disputed;
    expect(real).toBe(true);
    expect(mutant).toBe(false);
  });
});

/** Legs the parsers must agree on. `ok` is the rule (fail-closed, non-negative safe integer cents, string order id, string-or-null intent), written from `swap-legs.ts`'s contract. */
const OID = '00000000-0000-4000-8000-0000000000b1';
const GOOD = { order_id: OID, payment_intent_id: 'pi_1', card_cents: 1 };
const LEGS: ReadonlyArray<readonly [string, unknown, boolean]> = [
  ['empty array', [], true],
  ['one card leg', [{ order_id: OID, payment_intent_id: 'pi_1', card_cents: 4000 }], true],
  ['null intent (a credit-funded leg)', [{ order_id: OID, payment_intent_id: null, card_cents: 0 }], true],
  [
    'two legs',
    [
      { order_id: OID, payment_intent_id: 'pi_1', card_cents: 1 },
      { order_id: OID, payment_intent_id: null, card_cents: 2 },
    ],
    true,
  ],
  [
    'largest safe integer',
    [{ order_id: OID, payment_intent_id: 'pi_1', card_cents: 9007199254740991 }],
    true,
  ],
  [
    'one more than the largest safe integer',
    [{ order_id: OID, payment_intent_id: 'pi_1', card_cents: 9007199254740992 }],
    false,
  ],
  ['negative cents', [{ order_id: OID, payment_intent_id: 'pi_1', card_cents: -1 }], false],
  ['fractional cents', [{ order_id: OID, payment_intent_id: 'pi_1', card_cents: 1.5 }], false],
  ['cents as a string', [{ order_id: OID, payment_intent_id: 'pi_1', card_cents: '4000' }], false],
  ['cents missing', [{ order_id: OID, payment_intent_id: 'pi_1' }], false],
  // D-1 (reviewer R3 M-6): the 0034 predicate `jsonb_typeof(..) NOT IN (..)` was NULL for a missing key and accepted the leg; 0037 asks IS DISTINCT FROM
  ['intent key missing', [{ order_id: OID, card_cents: 1 }], false],
  ['order id missing', [{ payment_intent_id: 'pi_1', card_cents: 1 }], false],
  [
    'order id a number (second leg: the first one feeds a generated uuid column)',
    [GOOD, { order_id: 7, payment_intent_id: 'pi_1', card_cents: 1 }],
    false,
  ],
  ['intent a number', [{ order_id: OID, payment_intent_id: 5, card_cents: 1 }], false],
  [
    'one good leg and one malformed (whole value unusable)',
    [
      { order_id: OID, payment_intent_id: 'pi_1', card_cents: 1 },
      { order_id: OID, payment_intent_id: 'pi_2', card_cents: -5 },
    ],
    false,
  ],
  ['element is a string', ['x'], false],
  ['element is null', [null], false],
  ['element is an array', [[]], false],
  ['value is an object', { order_id: OID, payment_intent_id: 'pi_1', card_cents: 1 }, false],
  ['value is a string', 'legs', false],
  ['value is a number', 3, false],
  ['value is JSON null', null, false],
];

describe('[R3 M-6] the payment-legs parser: parseLegs and the definer agree on every row (a malformed value unlocks nothing)', () => {
  const fx = new M3Fixtures();
  let clock: string;
  beforeAll(() => {
    clock = fileClock();
    adminSql(ENSURE_TESTKIT_APPROVER_SQL);
  });
  afterAll(() => {
    retireStateSince(clock);
  });

  /** The definer as migration 0034 wrote it (the body 0037 corrects), taken from the frozen migration file. */
  const definer0034 = (): string => {
    const text = readFileSync(
      fileURLToPath(new URL('../../../db/migrations/2026121900034_t8_ops_api_grants.sql', import.meta.url)),
      'utf8',
    );
    const from = text.indexOf('CREATE FUNCTION commerce.api_unlock_dispute_swap(');
    const to = text.indexOf('END $$;', from);
    if (from < 0 || to < 0) throw new Error('the 0034 definer is not where it was');
    return text.slice(from, to + 'END $$;'.length).replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
  };
  const unlockedBy = async (legs: unknown, replaceDefinerWith?: string): Promise<number> => {
    const s = fx.student();
    const app = fx.application(s.id, { legsJson: JSON.stringify(legs).replace(/'/g, "''") });
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, dispute_status, chargeback_activated_at)
         VALUES ('${id}', 'dispute:${id}', 'DISPUTE', '${app.orderId}', 'IT_PARITY', 'SUCCEEDED', 'won', now())`,
    );
    return withSuperuserSessions(1, async ([session]) => {
      await session?.query('BEGIN');
      try {
        // DDL is transactional: the ROLLBACK below restores the current definer
        if (replaceDefinerWith !== undefined) await session?.query(replaceDefinerWith);
        await session?.query('SELECT pg_advisory_xact_lock(7401, 1)');
        const rows = await session?.query<{ cleared: number }>(
          `SELECT commerce.api_unlock_dispute_swap('${TESTKIT_APPROVER}'::uuid, '${app.id}'::uuid) AS cleared`,
        );
        return rows?.[0]?.cleared ?? -1;
      } finally {
        await session?.query('ROLLBACK');
      }
    });
  };

  it.each(LEGS)('%s', async (_name, legs, ok) => {
    expect(parseLegs(legs) !== undefined).toBe(ok);
    expect(await unlockedBy(legs)).toBe(ok ? 1 : 0);
  });

  it('[D-1] FAILING CONTROL: the 0034 body of the definer accepts the leg without the payment_intent_id key and unlocks; the corrected one (the LEGS row above) does not', async () => {
    const legs = [{ order_id: OID, card_cents: 1 }];
    expect(await unlockedBy(legs, definer0034())).toBe(1);
    expect(await unlockedBy(legs)).toBe(0);
  });

  it('a leg whose order id is not a UUID is the one place the two differ in KIND: parseLegs accepts a string, the definer refuses to cast it. Neither unlocks.', async () => {
    const legs = [GOOD, { order_id: 'not-a-uuid', payment_intent_id: 'pi_1', card_cents: 1 }];
    expect(parseLegs(legs)).toBeDefined();
    await expect(unlockedBy(legs)).rejects.toThrow(/invalid input syntax for type uuid/);
  });
});

async function localMigratorPassword(): Promise<string> {
  const { readFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const file = join(process.env['SECRETS_DIR'] ?? '', 'migrator_local_db_password');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'dev_migrator_local';
}
