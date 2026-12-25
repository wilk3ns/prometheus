import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection, withRawLogin, withSuperuserSessions } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { startBackgroundJobs } from '@prometheus/serve';
import { sql } from 'kysely';
import { wireSecurityWatch, type SecurityWatch } from '../src/composition/security-watch.js';
import {
  KyselyOpsLockHolders,
  OPS_LOCK_HELD_SAMPLES,
  OPS_LOCK_WATCHDOG_INTERVAL_MS,
  OpsLockWatchdog,
  type IncidentSinkPort,
  type OpsLockHolder,
} from '../src/modules/ops/index.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { opsApiLoginOptions } from './support/ops-api-it.js';

/**
 * [ENG-T8 P13b, reviewer D-1][ARCHITECT-D1-L0-RULING][ENG-T8 P17.2, ARCHITECT-P17-SPEC section 4][migrations 0041, 0046] A session of the ops-api that keeps a lock (the commerce mutex L0, or any other) is ended by the core. The holder is the REAL `ops_api_server` login that
 * has set its own bounds to 0, the watchdog is the real one on the real `app_core` login. Those that say so run on the production clock; the others look by hand, because the rule counts looks.
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const UNBOUND = `SET statement_timeout = 0; SET lock_timeout = 0; SET idle_in_transaction_session_timeout = 0`;
const TAKE = 'SELECT pg_advisory_xact_lock(7401, 1)';

describe('[ENG-T8 P13b][D-1][P17.2] the ops lock watchdog', () => {
  let appDb: Database;
  let clock: string;
  const { user, password } = opsApiLoginOptions('it-p13b-l0', 1);
  const OPS = { user, password: password ?? '' };
  const APP = { user: 'app_core', password: itConnection('app_core').password ?? '' };

  /** `byHand`: every look believes it comes 5 s after the one before (a look reads the clock once). */
  const newWatch = (byHand = true): SecurityWatch['opsLocks'] => {
    let looked = 0;
    return wireSecurityWatch({
      db: appDb,
      ids: createUuidV7Generator(systemClock),
      opsWebAuthn: { rpId: 'ops.it.example.eu', origin: 'https://ops.it.example.eu' },
      now: () =>
        byHand
          ? new Date(Date.UTC(2026, 11, 24) + (looked += 1) * OPS_LOCK_WATCHDOG_INTERVAL_MS)
          : new Date(),
      log: () => undefined,
    }).opsLocks;
  };
  const pages = (): string[] =>
    adminSql(
      `SELECT priority || ' ' || (summary_struct ->> 'pid') FROM ops.discrepancy_ticket WHERE category = 'OPS_LOCK_HOLDER_TERMINATED' AND created_at >= '${clock}' ORDER BY created_at`,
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
            name: 'ops-lock-watchdog',
            intervalMs: OPS_LOCK_WATCHDOG_INTERVAL_MS,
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
      for (let look = 1; look < OPS_LOCK_HELD_SAMPLES; look += 1)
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

  it('[C2-H2] on the production clock: a session-level lock whose session keeps running statements, one a second or one after the other, is ended within 30 s, and a waiting checkout goes on; FAILING CONTROL: judged by session and transaction (as before) the busy one is still there after 30 s', async () => {
    /** Idle at nearly every look, where the server names no transaction (`<backend>/0`): the old rule ended this one too. */
    const oneASecond = 'SELECT 1';
    /** In a transaction at every look, and never in the same one. */
    const oneAfterTheOther = 'SELECT pg_sleep(1)';
    /** The watch as it was: a holder is a session IN a transaction, so another transaction is another holder. */
    const byTransaction = (): SecurityWatch['opsLocks'] => {
      const sessions = new KyselyOpsLockHolders(appDb);
      const aliases = new Map<string, number>();
      return new OpsLockWatchdog({
        sessions: {
          holders: async () =>
            (await sessions.holders()).map(({ pid, transaction, advisory }) => {
              const key = `${pid}:${transaction}`;
              const alias = aliases.get(key) ?? aliases.size + 1;
              aliases.set(key, alias);
              return { pid: alias, transaction, advisory };
            }),
          terminate: (alias) =>
            sessions.terminate(Number([...aliases].find(([, a]) => a === alias)?.[0].split(':')[0])),
        },
        incidents: { raise: () => Promise.resolve() } as unknown as IncidentSinkPort,
        now: () => new Date(),
        log: () => undefined,
      });
    };
    /** When the holder was ended (`undefined`: not within `forMs`), and how long a checkout waited. */
    const hold = (
      watch: SecurityWatch['opsLocks'],
      statement: string,
      forMs: number,
    ): Promise<{ pid: number; endedAfterMs: number | undefined; checkoutAfterMs: number }> =>
      withRawLogin(OPS, async (s) => {
        await s.query(UNBOUND);
        await s.query('SELECT pg_advisory_lock(7401, 1)');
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
              name: 'ops-lock-watchdog',
              intervalMs: OPS_LOCK_WATCHDOG_INTERVAL_MS,
              run: () => watch.run(),
              onError: (error) => console.error(error),
            },
          ],
          () => undefined,
        );
        let endedAfterMs: number | undefined;
        try {
          while (endedAfterMs === undefined && Date.now() - started < forMs) {
            const ran = await s.query(statement).then(
              () => true,
              () => false,
            );
            if (!ran) endedAfterMs = Date.now() - started;
            else if (statement === oneASecond) await sleep(1_000);
          }
        } finally {
          await jobs.stop();
          if (endedAfterMs === undefined) await s.query('SELECT pg_advisory_unlock(7401, 1)');
        }
        return { pid, endedAfterMs, checkoutAfterMs: await checkout };
      });

    for (const statement of [oneASecond, oneAfterTheOther]) {
      const held = await hold(newWatch(false), statement, 35_000);
      expect(held.endedAfterMs, statement).toBeGreaterThan(19_000);
      expect(held.endedAfterMs, statement).toBeLessThan(30_000);
      expect(held.checkoutAfterMs, statement).toBeLessThan(30_000);
      expect(pages().filter((p) => p === `P1 ${held.pid}`)).toHaveLength(1);
    }
    const control = await hold(byTransaction(), oneAfterTheOther, 30_000);
    expect(control.endedAfterMs).toBeUndefined();
    expect(control.checkoutAfterMs).toBeGreaterThan(29_000);
  }, 150_000);

  it('[R5-L1, accepted] an honest pooled session that is found holding L0 at five looks in a row, each time in another transaction, is ended too, and the page says how many transactions it was', async () => {
    const watch = newWatch();
    await withRawLogin(OPS, async (s) => {
      const pid = await pidOf(s);
      for (let look = 1; look <= OPS_LOCK_HELD_SAMPLES; look += 1) {
        await s.query('BEGIN');
        await s.query(TAKE);
        const last = look === OPS_LOCK_HELD_SAMPLES;
        expect(await watch.run()).toEqual({ holders: 1, terminated: last ? 1 : 0 });
        if (!last) await s.query('COMMIT');
      }
      expect(await alive(s)).toBe(false);
      expect(
        adminSql(
          `SELECT (summary_struct ->> 'samples') || '|' || (summary_struct ->> 'transactions') FROM ops.discrepancy_ticket WHERE category = 'OPS_LOCK_HOLDER_TERMINATED' AND created_at >= '${clock}' AND summary_struct ->> 'pid' = '${pid}'`,
        ),
      ).toBe(`${OPS_LOCK_HELD_SAMPLES}|${OPS_LOCK_HELD_SAMPLES}`);
    });
  });

  /** Runs `watch` on the production schedule while `body` does. */
  const watching = async <T>(watch: SecurityWatch['opsLocks'], body: () => Promise<T>): Promise<T> => {
    const jobs = startBackgroundJobs(
      [
        {
          name: 'ops-lock-watchdog',
          intervalMs: OPS_LOCK_WATCHDOG_INTERVAL_MS,
          run: () => watch.run(),
          onError: (error) => console.error(error),
        },
      ],
      () => undefined,
    );
    try {
      return await body();
    } finally {
      await jobs.stop();
    }
  };
  const newTicket = (): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, summary_struct, status) VALUES ('${id}', 'P2', 'IT_LOCK_WATCHDOG', 'it-lock-watchdog:${id}', '{}', 'OPEN')`,
    );
    return id;
  };
  /** The four ways to hold something, none of them L0. */
  const FORMS: ReadonlyArray<readonly [string, readonly string[], string]> = [
    [
      'an open transaction that read a table',
      ['BEGIN', 'SELECT count(*) FROM ops.discrepancy_ticket'],
      'TRANSACTION',
    ],
    ['a session advisory lock', ["SELECT pg_advisory_lock(hashtextextended('it-p172', 0))"], 'ADVISORY'],
    [
      'a campaign seat lock',
      [
        'BEGIN',
        `SELECT pg_advisory_xact_lock(hashtextextended('commerce.price_campaign:${randomUUID()}', 0))`,
      ],
      'ADVISORY',
    ],
    ['row locks on tickets', ['BEGIN', 'TICKETS'], 'TRANSACTION'],
  ];
  const rowLocks = (): string =>
    `SELECT id FROM ops.discrepancy_ticket WHERE id IN ('${newTicket()}', '${newTicket()}') FOR UPDATE`;

  it('[P17.2] on the production clock: each of the four holder forms ends within 25 s, with one P1 that names its rule; an honest ops transaction of 14 s beside them survives', async () => {
    const watch = newWatch(false);
    // the pages are read when the schedule has stopped: a look ends every session before it raises the first one
    const ended = await watching(watch, async () => {
      await sleep(2_000); // the first look comes 3 s after the locks: the worst case is 25 s and the length of a look
      const held = FORMS.map(([form, statements, rule]) =>
        withRawLogin(OPS, async (s) => {
          await s.query(UNBOUND);
          const pid = await pidOf(s);
          for (const q of statements) await s.query(q === 'TICKETS' ? rowLocks() : q);
          const since = Date.now();
          await expect
            .poll(() => adminSql(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${pid}`), {
              interval: 100,
              timeout: 35_000,
            })
            .toBe('0');
          const endedAfterMs = Date.now() - since;
          expect(await alive(s), form).toBe(false);
          return { form, pid, rule, endedAfterMs };
        }),
      );
      const honest = withRawLogin(OPS, async (s) => {
        await s.query('SET statement_timeout = 0'); // only so that the sleep below is one statement
        await s.query('BEGIN');
        await s.query(rowLocks());
        await s.query('SELECT pg_advisory_xact_lock(7402, 14)');
        await s.query('SELECT pg_sleep(14)');
        await s.query('COMMIT');
        return alive(s);
      });
      expect(await honest).toBe(true);
      return Promise.all(held);
    });
    for (const { form, pid, rule, endedAfterMs } of ended) {
      expect(endedAfterMs, form).toBeGreaterThan(19_000);
      expect(endedAfterMs, form).toBeLessThan(25_000);
      expect(
        adminSql(
          `SELECT string_agg(priority || ' ' || (summary_struct ->> 'rule'), ',') FROM ops.discrepancy_ticket WHERE category = 'OPS_LOCK_HOLDER_TERMINATED' AND created_at >= '${clock}' AND summary_struct ->> 'pid' = '${pid}'`,
        ),
        form,
      ).toBe(`P1 ${rule}`);
    }
  }, 60_000);

  it('[P17.2] FAILING CONTROL: the watchdog as it was (it saw L0 only) leaves the row-lock holder alive after 30 s', async () => {
    const old = new OpsLockWatchdog({
      sessions: {
        holders: async () =>
          (
            await sql<OpsLockHolder>`
              SELECT DISTINCT l.pid, l.virtualtransaction AS transaction, true AS advisory
                FROM pg_catalog.pg_locks l JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
               WHERE l.locktype = 'advisory' AND l.classid = 7401 AND l.objid = 1 AND l.objsubid = 2 AND l.granted
                 AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
                 AND a.usename = 'ops_api_server'`.execute(appDb)
          ).rows,
        terminate: async (pid) =>
          (
            await sql<{
              ended: boolean;
            }>`SELECT ops.terminate_ops_l0_holder(${pid}::integer) AS ended`.execute(appDb)
          ).rows[0]?.ended === true,
      },
      incidents: { raise: () => Promise.resolve() } as unknown as IncidentSinkPort,
      now: () => new Date(),
      log: () => undefined,
    });
    await watching(old, () =>
      withRawLogin(OPS, async (s) => {
        await s.query(UNBOUND);
        await s.query('BEGIN');
        await s.query(rowLocks());
        await sleep(30_000);
        expect(await alive(s)).toBe(true);
        await s.query('ROLLBACK');
      }),
    );
  }, 60_000);

  it('[P17.2] a session that holds row locks in one short transaction after the other is ended by no rule', async () => {
    const watch = newWatch();
    await withRawLogin(OPS, async (s) => {
      for (let look = 0; look < OPS_LOCK_HELD_SAMPLES + 2; look += 1) {
        await s.query('BEGIN');
        await s.query(rowLocks());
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
      for (let look = 0; look < OPS_LOCK_HELD_SAMPLES + 2; look += 1)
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

  it('the definer of 0041, which the core no longer calls, ends only a session of the ops-api that holds L0 now: not one that holds nothing, not one that waits for it, not one that holds another lock', async () => {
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
