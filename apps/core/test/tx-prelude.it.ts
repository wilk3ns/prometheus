import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { Kysely, PostgresDialect } from 'kysely';
import {
  PRELUDE_VALUES,
  TransactionTimeoutConfiguredError,
  assertNoSessionTransactionTimeout,
  connectAs,
  createPool,
  pgErrorCode,
  runTx,
  type DB,
  type Database,
  type TxClass,
} from '@prometheus/db';
import { itConnection } from '@prometheus/db/testing';
import { adminSql } from './support/commerce-it.js';

/**
 * [T4-G5][consult 1 + 9.1 / 9.2 / 9.7] the per-class `SET LOCAL` prelude really is what the server enforces, no role
 * carries a `transaction_timeout`, a timer never leaks between transactions of one pooled connection, and the
 * role-level settings are exactly the architect's table.
 */
describe('[T4-G5] transaction prelude and role settings', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    await db?.destroy();
  });

  const show = async (trx: Parameters<Parameters<typeof runTx>[2]>[0], name: string) =>
    (await sql<{ v: string }>`SELECT current_setting(${name}) AS v`.execute(trx)).rows[0]?.v;

  it.each([
    ['COMMERCE', { lock: '200ms', statement: '5s', idle: '5s', tx: '10s' }],
    ['REJECTED_GATE', { lock: '2s', statement: '5s', idle: '5s', tx: '5s' }],
    ['DEFAULT', { lock: '0', statement: '10s', idle: '5s', tx: '15s' }],
  ] as const)(
    'class %s: SHOW inside the transaction equals the specified values',
    async (cls: TxClass, want) => {
      const seen = await runTx(db, cls, async (trx) => ({
        lock: await show(trx, 'lock_timeout'),
        statement: await show(trx, 'statement_timeout'),
        idle: await show(trx, 'idle_in_transaction_session_timeout'),
        tx: await show(trx, 'transaction_timeout'),
      }));
      expect(seen).toEqual(want);
      // and after the transaction the connection is back to the role defaults (SET LOCAL never leaks)
      const after = await sql<{ t: string }>`SELECT current_setting('transaction_timeout') AS t`.execute(db);
      expect(after.rows[0]?.t).toBe('0');
      expect(PRELUDE_VALUES[cls].transactionMs).toBeGreaterThan(0);
    },
  );

  it('COMMERCE holds L0 as the first statement: a second COMMERCE transaction waits for it and times out as LOCK_TIMEOUT_L0', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let acquired!: () => void;
    const got = new Promise<void>((r) => {
      acquired = r;
    });
    const holder = runTx(db, 'COMMERCE', async () => {
      acquired();
      await held;
    });
    await got;
    const started = Date.now();
    await expect(runTx(db, 'COMMERCE', () => Promise.resolve())).rejects.toMatchObject({
      name: 'DbBusyError',
      failure: 'LOCK_TIMEOUT_L0',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
    release();
    await holder;
  }, 20_000);

  it('boot check: a role-level transaction_timeout refuses to boot (and the REJECTED 5 s bound is lost) - failing control', async () => {
    adminSql(`ALTER ROLE app_core SET transaction_timeout = '15s'`);
    try {
      const pool = createPool({ ...itConnection('app_core'), user: 'app_core' });
      const poisoned = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
      try {
        await expect(assertNoSessionTransactionTimeout(poisoned)).rejects.toBeInstanceOf(
          TransactionTimeoutConfiguredError,
        );
        // the prelude's SET LOCAL 5s cannot shorten the already running 15s timer: 6 x 1.1 s survives
        const survived = await runTx(poisoned, 'REJECTED_GATE', async (trx) => {
          for (let i = 0; i < 6; i += 1) await sql`SELECT pg_sleep(1.1)`.execute(trx);
          return 'survived';
        });
        expect(survived).toBe('survived');
      } finally {
        await poisoned.destroy();
      }
    } finally {
      adminSql(`ALTER ROLE app_core RESET transaction_timeout`);
    }
    // the healthy configuration: the same unit is cut at 5 s (25P04 transaction_timeout -> session lost)
    const cut = runTx(db, 'REJECTED_GATE', async (trx) => {
      for (let i = 0; i < 6; i += 1) await sql`SELECT pg_sleep(1.1)`.execute(trx);
    });
    await expect(cut).rejects.toSatisfy(
      (e: unknown) => (e as Error).name === 'DbSessionLostError' || pgErrorCode(e) === '25P04',
    );
  }, 60_000);

  it('timer-leak: a 5 s transaction that commits at 1 s does not shorten the next one on the same pooled connection', async () => {
    const pool = createPool({ ...itConnection('app_core'), user: 'app_core', maxConnections: 1 });
    const single = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
    try {
      await runTx(single, 'REJECTED_GATE', async (trx) => {
        await sql`SELECT pg_sleep(1)`.execute(trx);
      });
      // a leaked 5 s timer would fire at ~5 s; DEFAULT allows 15 s
      const r = await runTx(single, 'DEFAULT', async (trx) => {
        for (let i = 0; i < 4; i += 1) await sql`SELECT pg_sleep(1.5)`.execute(trx);
        return 'ok';
      });
      expect(r).toBe('ok');
    } finally {
      await single.destroy();
    }
  }, 60_000);

  it('role settings (pg_db_role_setting) are exactly the architect table; transaction_timeout is set nowhere', async () => {
    const rows = await sql<{ rolname: string | null; datname: string | null; cfg: string[] }>`
      SELECT r.rolname, d.datname, s.setconfig AS cfg
        FROM pg_db_role_setting s
        LEFT JOIN pg_roles r ON r.oid = s.setrole
        LEFT JOIN pg_database d ON d.oid = s.setdatabase`.execute(db);
    const byRole = new Map<string, string[]>();
    for (const r of rows.rows) {
      const key = r.rolname ?? `db:${r.datname ?? '*'}`;
      byRole.set(key, [...(byRole.get(key) ?? []), ...r.cfg]);
    }
    const app = (byRole.get('app_core') ?? []).sort();
    expect(app).toEqual(['idle_in_transaction_session_timeout=15s', 'statement_timeout=10s']);
    expect(byRole.get('dbos_sys') ?? []).toEqual([]);
    for (const [who, cfg] of byRole) {
      expect(
        cfg.filter((c) => c.startsWith('transaction_timeout')),
        who,
      ).toEqual([]);
    }
    const server = await sql<{
      setting: string;
    }>`SELECT setting FROM pg_settings WHERE name = 'transaction_timeout'`.execute(db);
    expect(server.rows[0]?.setting).toBe('0');
  });
});
