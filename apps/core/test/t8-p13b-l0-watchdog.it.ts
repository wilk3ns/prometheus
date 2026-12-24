import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection, withRawLogin, withSuperuserSessions } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { startBackgroundJobs } from '@prometheus/serve';
import { sql } from 'kysely';
import { wireSecurityWatch, type SecurityWatch } from '../src/composition/security-watch.js';
import { L0_HELD_SAMPLES, L0_WATCHDOG_INTERVAL_MS } from '../src/modules/ops/index.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { opsApiLoginOptions } from './support/ops-api-it.js';

/**
 * [ENG-T8 P13b, reviewer D-1][ARCHITECT-D1-L0-RULING][migration 0041] A session of the ops-api that keeps the commerce mutex (L0) is ended by the core. The holder is the REAL `ops_api_server` login that
 * has set its own bounds to 0, the watchdog is the real one on the real `app_core` login. One test runs on the production clock; the others look by hand, because the rule counts looks.
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const UNBOUND = `SET statement_timeout = 0; SET lock_timeout = 0; SET idle_in_transaction_session_timeout = 0`;
const TAKE = 'SELECT pg_advisory_xact_lock(7401, 1)';

describe('[ENG-T8 P13b][D-1] the L0 watchdog', () => {
  let appDb: Database;
  let clock: string;
  const { user, password } = opsApiLoginOptions('it-p13b-l0', 1);
  const OPS = { user, password: password ?? '' };
  const APP = { user: 'app_core', password: itConnection('app_core').password ?? '' };

  /** `byHand`: every look believes it comes 5 s after the one before (a look reads the clock once). */
  const newWatch = (byHand = true): SecurityWatch['l0'] => {
    let looked = 0;
    return wireSecurityWatch({
      db: appDb,
      ids: createUuidV7Generator(systemClock),
      opsWebAuthn: { rpId: 'ops.it.example.eu', origin: 'https://ops.it.example.eu' },
      now: () =>
        byHand ? new Date(Date.UTC(2026, 11, 24) + (looked += 1) * L0_WATCHDOG_INTERVAL_MS) : new Date(),
      log: () => undefined,
    }).l0;
  };
  const pages = (): string[] =>
    adminSql(
      `SELECT priority || ' ' || (summary_struct ->> 'pid') FROM ops.discrepancy_ticket WHERE category = 'OPS_L0_HOLDER_TERMINATED' AND created_at >= '${clock}' ORDER BY created_at`,
    )
      .split('\n')
      .filter((l) => l !== '');
  const l0Holders = (): number =>
    Number(
      adminSql(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 7401 AND objid = 1 AND objsubid = 2 AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
      ),
    );
  const pidOf = async (s: { query<T extends Record<string, unknown>>(t: string): Promise<{ rows: T[] }> }) =>
    (await s.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
  const alive = async (s: { query(t: string): Promise<unknown> }): Promise<boolean> =>
    s.query('SELECT 1').then(
      () => true,
      () => false,
    );

  beforeAll(async () => {
    clock = fileClock();
    appDb = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    retireStateSince(clock);
    await appDb?.destroy();
  });

  it('on the production clock: a session that unset its bounds and keeps issuing statements is ended after 20 s of looks, a checkout that was waiting goes on, and ONE P1 names the session', async () => {
    const watch = newWatch(false);
    await withRawLogin(OPS, async (s) => {
      await s.query(UNBOUND);
      await s.query('BEGIN');
      await s.query(TAKE);
      const pid = await pidOf(s);
      const started = Date.now();
      const checkout = withRawLogin(APP, async (waiting) => {
        await waiting.query(UNBOUND);
        await waiting.query(TAKE);
        return Date.now() - started;
      });
      const jobs = startBackgroundJobs(
        [
          {
            name: 'ops-l0-watchdog',
            intervalMs: L0_WATCHDOG_INTERVAL_MS,
            run: () => watch.run(),
            onError: (error) => console.error(error),
          },
        ],
        () => undefined,
      );
      try {
        let lastAlive = 0;
        while (Date.now() - started < 35_000 && (await alive(s))) {
          lastAlive = Date.now() - started;
          await sleep(250);
        }
        const waited = await checkout;
        expect(lastAlive).toBeGreaterThan(19_000); // never sooner than 20 s of looks
        expect(waited).toBeLessThan(33_000);
        expect(await alive(s)).toBe(false);
      } finally {
        await jobs.stop();
      }
      expect(pages()).toEqual([`P1 ${pid}`]);
    });
  }, 60_000);

  it('FAILING CONTROL: without the watchdog the same session still holds L0 after 30 s', async () => {
    await withRawLogin(OPS, async (s) => {
      await s.query(UNBOUND);
      await s.query('BEGIN');
      await s.query(TAKE);
      for (const until = Date.now() + 30_000; Date.now() < until; await sleep(1_000))
        expect(await alive(s)).toBe(true);
      expect(l0Holders()).toBe(1);
      await s.query('ROLLBACK');
    });
  }, 60_000);

  it('a session-level lock, which no transaction bound could ever end, is ended at the fifth look and not at the fourth', async () => {
    const watch = newWatch();
    await withRawLogin(OPS, async (s) => {
      await s.query('SELECT pg_advisory_lock(7401, 1)');
      const pid = await pidOf(s);
      for (let look = 1; look < L0_HELD_SAMPLES; look += 1)
        expect(await watch.run()).toEqual({ holders: 1, terminated: 0 });
      expect(await alive(s)).toBe(true);
      expect(await watch.run()).toEqual({ holders: 1, terminated: 1 });
      await expect.poll(l0Holders).toBe(0);
      expect(await alive(s)).toBe(false);
      expect(pages().filter((p) => p === `P1 ${pid}`)).toHaveLength(1);
      expect(await watch.run()).toEqual({ holders: 0, terminated: 0 });
      expect(pages().filter((p) => p === `P1 ${pid}`)).toHaveLength(1);
    });
  });

  it('a normal ops transaction of 10 s (three looks) survives, and so does the same session taking L0 again after a look without it', async () => {
    const watch = newWatch();
    const before = pages().length;
    await withRawLogin(OPS, async (s) => {
      for (let transaction = 0; transaction < 3; transaction += 1) {
        await s.query('BEGIN');
        await s.query(TAKE);
        for (let look = 0; look < 3; look += 1)
          expect(await watch.run()).toEqual({ holders: 1, terminated: 0 });
        await s.query('COMMIT');
        expect(await watch.run()).toEqual({ holders: 0, terminated: 0 });
      }
      expect(await alive(s)).toBe(true);
    });
    expect(pages()).toHaveLength(before);
  });

  it('[R5-L1] an honest pooled session that is found holding L0 at every look, each time in another transaction, is never ended', async () => {
    const watch = newWatch();
    await withRawLogin(OPS, async (s) => {
      for (let transaction = 0; transaction < L0_HELD_SAMPLES * 2; transaction += 1) {
        await s.query('BEGIN');
        await s.query(TAKE);
        expect(await watch.run()).toEqual({ holders: 1, terminated: 0 });
        await s.query('COMMIT');
      }
      expect(await alive(s)).toBe(true);
    });
  });

  it('a holder that is not the ops-api login is never counted nor ended, by the watchdog or by the definer itself', async () => {
    const watch = newWatch();
    await withRawLogin(APP, async (s) => {
      await s.query('BEGIN');
      await s.query(TAKE);
      const pid = await pidOf(s);
      for (let look = 0; look < L0_HELD_SAMPLES + 2; look += 1)
        expect(await watch.run()).toEqual({ holders: 0, terminated: 0 });
      expect(
        (
          await sql<{ ended: boolean }>`SELECT ops.terminate_ops_l0_holder(${pid}::integer) AS ended`.execute(
            appDb,
          )
        ).rows,
      ).toEqual([{ ended: false }]);
      expect(await alive(s)).toBe(true);
      await s.query('ROLLBACK');
    });
  });

  it('the definer ends only a session of the ops-api that holds L0 now: not one that holds nothing, not one that waits for it, not one that holds another lock', async () => {
    const end = async (pid: number): Promise<boolean | undefined> =>
      (
        await sql<{ ended: boolean }>`SELECT ops.terminate_ops_l0_holder(${pid}::integer) AS ended`.execute(
          appDb,
        )
      ).rows[0]?.ended;
    await withRawLogin(OPS, async (s) => {
      const pid = await pidOf(s);
      expect(await end(pid)).toBe(false);
      await s.query('SELECT pg_advisory_lock(7401, 2), pg_advisory_lock(7402, 1)');
      expect(await end(pid)).toBe(false);
      await withSuperuserSessions(1, async ([holder]) => {
        if (holder === undefined) throw new Error('no session');
        await holder.query('BEGIN');
        await holder.query(TAKE);
        const waiting = s.query(TAKE);
        await expect
          .poll(() => Number(adminSql(`SELECT count(*) FROM pg_locks WHERE pid = ${pid} AND NOT granted`)))
          .toBe(1);
        expect(await end(pid)).toBe(false);
        await holder.query('ROLLBACK');
        await waiting;
      });
      expect(await alive(s)).toBe(true);
      await s.query('SELECT pg_advisory_lock_shared(7401, 1)');
      expect(await end(pid)).toBe(true); // a shared hold stops every checkout too
      expect(await alive(s)).toBe(false);
    });
  });

  it('neither the ops-api login nor a direct pg_terminate_backend by the core can end a session', async () => {
    await withRawLogin(OPS, async (victim) => {
      const pid = await pidOf(victim);
      await withRawLogin(OPS, async (s) => {
        await expect(s.query(`SELECT ops.terminate_ops_l0_holder(${pid})`)).rejects.toThrow(
          'permission denied',
        );
      });
      await withRawLogin(APP, async (s) => {
        await expect(s.query(`SELECT pg_terminate_backend(${pid})`)).rejects.toThrow('permission denied');
      });
      expect(await alive(victim)).toBe(true);
    });
  });
});
