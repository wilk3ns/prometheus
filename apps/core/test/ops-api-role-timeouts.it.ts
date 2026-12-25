import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminSql,
  withRawLogin,
  withSuperuserSessions,
  type RawSession,
  type SuperuserSession,
} from '@prometheus/db/testing';

/**
 * [reviewer R3 M-4] The ops-api login carries role-level bounds, because a raw connection never sends the application's `SET LOCAL` prelude and any login may take the L0 advisory lock (7401, 1) that
 * every checkout waits on. The expected values are written here from the justification in `scripts/db.mjs` (OPS_API_SERVER_TIMEOUTS_SQL), not read from it.
 * Each behaviour is driven as the REAL `ops_api_server` login; the control is a login with the same grants and NO bounds, which holds L0 for as long as it likes.
 */
const EXPECTED = {
  statement_timeout: '10s',
  lock_timeout: '5s',
  idle_in_transaction_session_timeout: '5s',
} as const;

const L0 = 'SELECT pg_try_advisory_xact_lock(7401, 1) AS got';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function secret(name: string, fallback: string): string {
  const file = join(process.env['SECRETS_DIR'] ?? '', name);
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : fallback;
}
const OPS = { user: 'ops_api_server', password: secret('ops_api_server_db_password', 'dev_ops_api_server') };
const UNBOUNDED = { user: 'it_p9b_unbounded', password: 'it-p9b-unbounded-pw' };

async function failure(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return 'NO_ERROR';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Can ANOTHER session take L0 right now? (a fresh transaction on a superuser session, rolled back) */
async function l0IsFree(other: SuperuserSession): Promise<boolean> {
  await other.query('BEGIN');
  try {
    return (await other.query<{ got: boolean }>(L0))[0]?.got === true;
  } finally {
    await other.query('ROLLBACK');
  }
}

describe('[R3 M-4] ops_api_server role-level timeouts', () => {
  beforeAll(() => {
    adminSql(
      `DO $r$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${UNBOUNDED.user}') THEN CREATE ROLE ${UNBOUNDED.user} LOGIN PASSWORD '${UNBOUNDED.password}'; END IF;
       END $r$;
       GRANT ops_api TO ${UNBOUNDED.user} WITH INHERIT TRUE, SET FALSE`,
    );
  });
  afterAll(() => {
    adminSql(`REVOKE ops_api FROM ${UNBOUNDED.user}; DROP ROLE IF EXISTS ${UNBOUNDED.user}`);
  });

  it('the login carries the three bounds (db:dev-roles), and the unbounded control carries none', async () => {
    await withRawLogin(OPS, async (s) => {
      for (const [name, value] of Object.entries(EXPECTED))
        expect(
          (await s.query<{ v: string }>(`SELECT current_setting('${name}') AS v`)).rows[0]?.v,
          name,
        ).toBe(value);
    });
    await withRawLogin(UNBOUNDED, async (s) => {
      for (const name of Object.keys(EXPECTED))
        expect(
          (await s.query<{ v: string }>(`SELECT current_setting('${name}') AS v`)).rows[0]?.v,
          name,
        ).toBe('0');
    });
  });

  async function holdL0AndGoQuiet(
    login: typeof OPS,
    quietMs: number,
  ): Promise<{ freeWhileHeld: boolean; freeAfter: boolean; next: string }> {
    return withSuperuserSessions(1, async ([other]) => {
      if (other === undefined) throw new Error('no session');
      return withRawLogin(login, async (s: RawSession) => {
        await s.query('BEGIN');
        await s.query('SELECT pg_advisory_xact_lock(7401, 1)');
        const freeWhileHeld = await l0IsFree(other);
        await sleep(quietMs);
        const freeAfter = await l0IsFree(other);
        const next = await failure(s.query('SELECT 1'));
        return { freeWhileHeld, freeAfter, next };
      });
    });
  }

  it('a session that takes L0 and goes quiet is killed after 5 s idle in transaction, and L0 is free again', async () => {
    const r = await holdL0AndGoQuiet(OPS, 6500);
    expect(r.freeWhileHeld).toBe(false);
    expect(r.freeAfter).toBe(true);
    expect(r.next).toMatch(
      /idle-in-transaction|terminating connection|Connection terminated|connection error/i,
    );
  }, 30_000);

  it('FAILING CONTROL: the same session on a login without the bounds still holds L0 after the same quiet time', async () => {
    const r = await holdL0AndGoQuiet(UNBOUNDED, 6500);
    expect(r.freeWhileHeld).toBe(false);
    expect(r.freeAfter).toBe(false);
    expect(r.next).toBe('NO_ERROR');
  }, 30_000);

  // R3 M-4, ruled (ARCHITECT-D1-L0-RULING): `transaction_timeout` cannot be a role setting (`assertNoSessionTransactionTimeout` refuses it), so a session that keeps issuing
  // statements never goes idle and keeps L0. This test pins what the role settings alone do; what ends such a session is the core's lock watchdog (`t8-ops-lock-watchdog.it.ts`).
  it('the role settings alone do not end a session that keeps issuing statements: it keeps L0 (nothing in them bounds the transaction as a whole)', async () => {
    await withSuperuserSessions(1, async ([other]) => {
      if (other === undefined) throw new Error('no session');
      await withRawLogin(OPS, async (s) => {
        await s.query('BEGIN');
        await s.query('SELECT pg_advisory_xact_lock(7401, 1)');
        const started = Date.now();
        while (Date.now() - started < 8_000)
          expect(await failure(s.query('SELECT pg_sleep(1)'))).toBe('NO_ERROR');
        expect(await l0IsFree(other)).toBe(false);
        await s.query('ROLLBACK');
        expect(await l0IsFree(other)).toBe(true);
      });
    });
  }, 30_000);

  it('statement_timeout cuts a 12 s statement at 10 s, lock_timeout cuts a lock wait at 5 s', async () => {
    await withRawLogin(OPS, async (s) => {
      const t0 = Date.now();
      expect(await failure(s.query('SELECT pg_sleep(12)'))).toMatch(/statement timeout/i);
      expect(Date.now() - t0).toBeLessThan(11_500);
    });
    await withSuperuserSessions(1, async ([other]) => {
      if (other === undefined) throw new Error('no session');
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(7777, 1)');
      try {
        await withRawLogin(OPS, async (s) => {
          const t0 = Date.now();
          expect(await failure(s.query('SELECT pg_advisory_lock(7777, 1)'))).toMatch(/lock timeout/i);
          expect(Date.now() - t0).toBeLessThan(6_500);
        });
      } finally {
        await other.query('ROLLBACK');
      }
    });
  }, 40_000);
});
