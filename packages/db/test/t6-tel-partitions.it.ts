import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { adminSql } from './testing.js';
import { adminUrl } from '../../../scripts/env.mjs';

/**
 * [T6-M-A1][TC-21 A-3][reviewer M-1] lock order of the `tel` maintenance functions.
 *  - A-3: `refresh_observatory_views` takes the SAME advisory lock (7417, 1) as `ensure_monthly_partitions` and `drop_expired_partitions`,
 *    so refresh can never hold ACCESS SHARE on events while ensure holds ACCESS EXCLUSIVE on sessions (40P01). Proven by exclusion, by a
 *    50-iteration run with 0 deadlocks, and by the forced interleave that deadlocks WITHOUT the lock (control).
 *  - M-1: `drop_expired_partitions` drops sessions BEFORE events (the order of the erasure trigger and the stitch: sessions -> events).
 *    CONTROL: a scratch function that drops events first deadlocks against the same erasure-order transaction.
 */
const { Client } = pg;
const DB = process.env['PG_DATABASE'] ?? 'prometheus_it';
const clients: pg.Client[] = [];
const connect = async (): Promise<pg.Client> => {
  const c = new Client({ connectionString: adminUrl(DB) });
  await c.connect();
  clients.push(c);
  return c;
};
const OLD_MONTH = adminSql(`SELECT to_char(date_trunc('month', now() - interval '300 days'), 'YYYYMM')`);
const monthBounds = (): string[] =>
  adminSql(
    `SELECT date_trunc('month', now() - interval '300 days')::text || '|' || (date_trunc('month', now() - interval '300 days') + interval '1 month')::text`,
  ).split('|');
const createOldPartitions = (): void => {
  const [lo, hi] = monthBounds();
  void adminSql(
    `SET lock_timeout = '30s';
     CREATE TABLE IF NOT EXISTS tel.analytics_session_p${OLD_MONTH} PARTITION OF tel.analytics_session FOR VALUES FROM ('${lo}') TO ('${hi}');
     CREATE TABLE IF NOT EXISTS tel.user_behavior_event_p${OLD_MONTH} PARTITION OF tel.user_behavior_event FOR VALUES FROM ('${lo}') TO ('${hi}')`,
  );
};
/**
 * The SQL that drops next month's partitions. A superuser statement runs through a synchronous call (`adminSql`) that blocks the event loop, so a
 * lock held by one of THIS file's own open connections would block it for ever: `lock_timeout` turns that into a failing test, not a hang. It takes the
 * maintenance advisory lock like the product's own functions do: the scaffolding is then excluded from refresh and ensure instead of deadlocking against them
 * (a `DROP` that is not under the lock is a second, test-only lock order; at `docker exec` latency the refresh had always finished before it started).
 */
const DROP_NEXT_MONTH_SQL = `SET lock_timeout = '30s';
    SELECT pg_advisory_xact_lock(7417, 1);
    DO $$ DECLARE m text := to_char(date_trunc('month', now()) + interval '1 month', 'YYYYMM'); BEGIN
       EXECUTE format('DROP TABLE IF EXISTS tel.analytics_session_p%s', m);
       EXECUTE format('DROP TABLE IF EXISTS tel.user_behavior_event_p%s', m); END $$`;
const dropNextMonth = (): void => void adminSql(DROP_NEXT_MONTH_SQL);
const isDeadlock = (e: unknown): boolean => (e as { code?: string }).code === '40P01';

/** Waits until the backend `pid` is blocked on a lock (the interleave is then deterministic). */
async function blocked(admin: pg.Client, pid: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const r = await admin.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [pid],
    );
    if (r.rowCount === 1) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the backend never blocked');
}
const pidOf = async (c: pg.Client): Promise<number> =>
  ((await c.query('SELECT pg_backend_pid() AS pid')).rows[0] as { pid: number }).pid;

beforeAll(() => {
  adminSql(
    `DROP FUNCTION IF EXISTS tel.t6_refresh_nolock(); DROP FUNCTION IF EXISTS tel.t6_drop_events_first()`,
  );
});
afterAll(async () => {
  for (const c of clients) await c.end().catch(() => undefined);
  adminSql(`DROP FUNCTION IF EXISTS tel.t6_refresh_nolock(); DROP FUNCTION IF EXISTS tel.t6_drop_events_first();
            DROP TABLE IF EXISTS tel.analytics_session_p${OLD_MONTH}; DROP TABLE IF EXISTS tel.user_behavior_event_p${OLD_MONTH}`);
  dropNextMonth();
});

describe('[T6-M-A1][A-3] refresh, ensure and drop share one advisory lock', () => {
  it('refresh holds the maintenance lock: ensure_monthly_partitions waits until the refresh transaction ends', async () => {
    dropNextMonth();
    const [a, b, admin] = [await connect(), await connect(), await connect()];
    await a.query('BEGIN');
    await a.query('SELECT tel.refresh_observatory_views()');
    const pid = await pidOf(b);
    const ensure = b.query('SELECT tel.ensure_monthly_partitions(1)');
    await blocked(admin, pid);
    await a.query('COMMIT');
    await expect(ensure).resolves.toBeDefined();
  });

  it('50 iterations of refresh in one session against ensure(1) in another, with next-month rows sitting in DEFAULT: 0 deadlocks (40P01)', async () => {
    const [a, b] = [await connect(), await connect()];
    let deadlocks = 0;
    const refreshing = (async () => {
      for (let i = 0; i < 50; i += 1)
        await a.query('SELECT tel.refresh_observatory_views()').catch((e: unknown) => {
          if (isDeadlock(e)) deadlocks += 1;
          else throw e;
        });
    })();
    const ensuring = (async () => {
      for (let i = 0; i < 50; i += 1) {
        // one synchronous admin call per iteration (the loop was latency-bound when each call was a `docker exec`)
        adminSql(
          `${DROP_NEXT_MONTH_SQL};
           INSERT INTO tel.analytics_session (session_id, started_at) VALUES ('${randomUUID()}', date_trunc('month', now()) + interval '1 month' + interval '1 day')`,
        );
        await b.query('SELECT tel.ensure_monthly_partitions(1)').catch((e: unknown) => {
          if (isDeadlock(e)) deadlocks += 1;
          else throw e;
        });
      }
    })();
    await Promise.all([refreshing, ensuring]);
    expect(deadlocks).toBe(0);
  }, 300_000);

  it('CONTROL: a refresh without the advisory lock, interleaved as ACCESS SHARE(events) -> ensure -> SELECT(sessions), deadlocks (40P01)', async () => {
    dropNextMonth();
    const [a, b, admin] = [await connect(), await connect(), await connect()];
    await a.query('BEGIN');
    try {
      await a.query('LOCK TABLE tel.user_behavior_event IN ACCESS SHARE MODE');
      const pid = await pidOf(b);
      const ensure = b.query('SELECT tel.ensure_monthly_partitions(1)').catch((e: unknown) => e);
      await blocked(admin, pid); // ensure holds sessions ACCESS EXCLUSIVE and waits on events
      const touch = a.query('SELECT 1 FROM tel.analytics_session LIMIT 1').catch((e: unknown) => e);
      const [x, y] = await Promise.all([ensure, touch]);
      expect([x, y].filter(isDeadlock)).toHaveLength(1);
    } finally {
      // never leave the ACCESS SHARE lock behind: the next test's synchronous admin statement would wait on it for ever
      await a.query('ROLLBACK').catch(() => undefined);
    }
  });
});

describe('[T6-M-A1][M-1] drop_expired_partitions drops sessions before events', () => {
  const erasureOrderThenDrop = async (dropSql: string): Promise<unknown[]> => {
    createOldPartitions();
    const applicant = randomUUID();
    const [eraser, dropper, admin] = [await connect(), await connect(), await connect()];
    await eraser.query('BEGIN');
    await eraser.query('UPDATE tel.analytics_session SET applicant_id = NULL WHERE applicant_id = $1', [
      applicant,
    ]); // trigger step 1
    const pid = await pidOf(dropper);
    const drop = dropper.query(dropSql).catch((e: unknown) => e);
    await blocked(admin, pid); // the dropper waits for the sessions lock the eraser holds
    const second = eraser // trigger step 2: events
      .query('DELETE FROM tel.user_behavior_event WHERE applicant_id = $1', [applicant])
      .then(() => eraser.query('COMMIT'))
      .catch((e: unknown) => e);
    const out = await Promise.all([drop, second]);
    await eraser.query('ROLLBACK').catch(() => undefined);
    return out;
  };

  it('the real function: the erasure-order transaction commits and the drop completes (no 40P01)', async () => {
    const out = await erasureOrderThenDrop('SELECT tel.drop_expired_partitions()');
    expect(out.filter(isDeadlock)).toHaveLength(0);
    expect(
      adminSql(
        `SELECT count(*) FROM pg_class WHERE relname IN ('analytics_session_p${OLD_MONTH}','user_behavior_event_p${OLD_MONTH}')`,
      ),
    ).toBe('0');
  });

  it('CONTROL: the same drop with events first (the pre-fix catalogue order) deadlocks against the erasure order (40P01)', async () => {
    adminSql(
      `CREATE FUNCTION tel.t6_drop_events_first() RETURNS void LANGUAGE plpgsql AS $$ BEGIN
         PERFORM pg_catalog.pg_advisory_xact_lock(7417, 1);
         EXECUTE 'DROP TABLE tel.user_behavior_event_p${OLD_MONTH}';
         EXECUTE 'DROP TABLE tel.analytics_session_p${OLD_MONTH}'; END $$`,
    );
    const out = await erasureOrderThenDrop('SELECT tel.t6_drop_events_first()');
    expect(out.filter(isDeadlock)).toHaveLength(1);
  });
});
