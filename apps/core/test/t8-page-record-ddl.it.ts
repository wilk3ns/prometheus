import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, itConnection, withRawLogin, withSuperuserSessions } from '@prometheus/db/testing';
import { rollbackNotice } from '../../../scripts/db-rollback-preflights.mjs';
import { assertT8PageRecord } from '../../../scripts/db-t8-page-record.mjs';
import { opsApiLoginOptions } from './support/ops-api-it.js';
import { functionBefore } from './support/session-as.js';

/**
 * [ENG-T8 P17.1][ARCHITECT-P17-SPEC, migration 0046] what the database holds for the pages and the scheduled jobs of the core: the ops-api login has nothing on either table, the record of a page outlives a lock
 * the login holds on the ticket, and the core may end a session of the login that holds a lock, and only such a one. The ops-api side is the REAL `ops_api_server` login.
 */
const V = '2026122500046';
const RUN = randomUUID().slice(0, 8);
const TABLES = ['ops.ticket_page_sent', 'ops.core_job_claim'];

const { user, password } = opsApiLoginOptions('it-p171-ddl', 1);
const OPS = { user, password: password ?? '' };
const CORE = { user: 'app_core', password: itConnection('app_core').password ?? '' };

const newTicket = (): string => {
  const id = randomUUID();
  adminSql(
    `INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, summary_struct) VALUES ('${id}', 'P1', 'IT_CORE', 'ddl:it171-${RUN}-${id}', '{}')`,
  );
  return id;
};
const stamped = (id: string): string =>
  adminSql(`SELECT tg_alert_sent_at IS NOT NULL FROM ops.discrepancy_ticket WHERE id = '${id}'`);
const recorded = (id: string): string =>
  adminSql(`SELECT count(*) FROM ops.ticket_page_sent WHERE ticket_id = '${id}' AND sent_at IS NOT NULL`);
const markSql = (id: string): string => `SELECT ops.ticket_mark_alerted(ARRAY['${id}']::uuid[])`;

afterAll(() => {
  adminSql(
    `DELETE FROM ops.ticket_page_sent WHERE ticket_id IN (SELECT id FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'ddl:it171-${RUN}-%');
     DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'ddl:it171-${RUN}-%'`,
  );
});

describe('[ENG-T8 P17.1] test 7: `pnpm db:verify` holds that the ops-api has no privilege on either table', () => {
  const after = (change: string) => (query: string) => adminSql(`BEGIN; ${change}; ${query}; ROLLBACK`);

  it('the facts of db:verify hold', () => {
    expect(() => assertT8PageRecord(adminSql)).not.toThrow();
    expect(() => assertT8PageRecord(after('SELECT 1 WHERE false'))).not.toThrow();
  });

  it.each(
    TABLES.flatMap((table) =>
      [
        `SELECT ON ${table} TO ops_api`,
        `DELETE ON ${table} TO ops_api_server`,
        `UPDATE (${table === 'ops.core_job_claim' ? 'claimed_until' : 'sent_at'}) ON ${table} TO ops_api`,
        `SELECT ON ${table} TO PUBLIC`,
      ].map((grant) => [grant, table] as const),
    ),
  )('CONTROL: GRANT %s fails it by name', (grant, table) => {
    expect(() => assertT8PageRecord(after(`GRANT ${grant}`))).toThrow(
      `only app_core holds a privilege on ${table}`,
    );
  });

  it('the login itself is refused every statement on them', async () => {
    await withRawLogin(OPS, async (s) => {
      for (const statement of [
        ...TABLES.flatMap((t) => [`SELECT 1 FROM ${t}`, `DELETE FROM ${t}`]),
        `INSERT INTO ops.ticket_page_sent (ticket_id, sent_at) VALUES ('${randomUUID()}', now())`,
        `UPDATE ops.core_job_claim SET claimed_until = 'infinity'`,
      ])
        await expect(s.query(statement), statement).rejects.toMatchObject({ code: '42501' });
    });
  });
});

describe('[ENG-T8 P17.1] ops.ticket_mark_alerted records the page before it stamps the ticket', () => {
  it('while the login holds the ticket row the call answers after about 1 s: the page is recorded, the ticket is not stamped, and a later call stamps it without moving the record; CONTROL: the function of 0045 fails and leaves nothing', async () => {
    const id = newTicket();
    await withRawLogin(OPS, async (ops) => {
      await ops.query('BEGIN');
      await ops.query(`SELECT 1 FROM ops.discrepancy_ticket WHERE id = '${id}' FOR UPDATE`);
      await withSuperuserSessions(1, async ([s]) => {
        await s?.query('BEGIN');
        await s?.query(functionBefore(V, 'ops.ticket_mark_alerted'));
        await expect(s?.query(markSql(id))).rejects.toMatchObject({ code: '55P03' });
        await s?.query('ROLLBACK');
      });
      expect(recorded(id)).toBe('0');
      await withRawLogin(CORE, async (core) => {
        const from = performance.now();
        await core.query(markSql(id));
        const waited = performance.now() - from;
        expect(waited).toBeGreaterThan(900);
        expect(waited).toBeLessThan(3000);
      });
      expect([recorded(id), stamped(id)]).toEqual(['1', 'f']);
      await ops.query('ROLLBACK');
    });
    const sentAt = (): string =>
      adminSql(`SELECT sent_at::text FROM ops.ticket_page_sent WHERE ticket_id = '${id}'`);
    const first = sentAt();
    await withRawLogin(CORE, (core) => core.query(markSql(id)));
    expect([sentAt(), stamped(id)]).toEqual([first, 't']);
  });
});

describe('[ENG-T8 P17.1] ops.terminate_ops_session', () => {
  type Login = Parameters<Parameters<typeof withRawLogin>[1]>[0];
  const pidOf = async (s: Login): Promise<number> =>
    (await s.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
  const alive = (s: Login): Promise<boolean> =>
    s.query('SELECT 1').then(
      () => true,
      () => false,
    );
  const end = (pid: number): Promise<boolean> =>
    withRawLogin(
      CORE,
      async (s) =>
        (await s.query<{ ended: boolean }>(`SELECT ops.terminate_ops_session(${pid}) AS ended`)).rows[0]
          ?.ended === true,
    );
  let ticketId: string;
  beforeAll(() => {
    ticketId = newTicket();
  });

  it.each([
    [
      'a row lock on a ticket',
      () => `SELECT 1 FROM ops.discrepancy_ticket WHERE id = '${ticketId}' FOR UPDATE`,
    ],
    ['a lock of its transaction', () => 'SELECT pg_advisory_xact_lock(7401, 2)'],
  ])('ends a session of the login that holds %s', async (_what, hold) => {
    await withRawLogin(OPS, async (s) => {
      const pid = await pidOf(s);
      await s.query('BEGIN');
      await s.query(hold());
      expect(await end(pid)).toBe(true);
      expect(await alive(s)).toBe(false);
    });
  });

  it('ends one that holds a lock of its session, outside any transaction', async () => {
    await withRawLogin(OPS, async (s) => {
      const pid = await pidOf(s);
      await s.query(`SELECT pg_advisory_lock(hashtextextended('it171-${RUN}', 0))`);
      expect(await end(pid)).toBe(true);
      expect(await alive(s)).toBe(false);
    });
  });

  it('leaves one that holds none: idle, or in a transaction that took nothing', async () => {
    await withRawLogin(OPS, async (s) => {
      const pid = await pidOf(s);
      expect(await end(pid)).toBe(false);
      await s.query('BEGIN');
      expect(await end(pid)).toBe(false);
      await s.query('ROLLBACK');
      expect(await alive(s)).toBe(true);
    });
  });

  it('leaves every other login, whatever it holds, and answers false for a pid that is nobody', async () => {
    await withRawLogin(CORE, async (s) => {
      const pid = await pidOf(s);
      await s.query('BEGIN');
      await s.query('SELECT pg_advisory_xact_lock(7401, 2)');
      expect(await end(pid)).toBe(false);
      expect(await alive(s)).toBe(true);
    });
    expect(await end(2_147_483_647)).toBe(false);
  });

  it('the login cannot call it', async () => {
    await withRawLogin(OPS, async (s) => {
      await expect(s.query('SELECT ops.terminate_ops_session(1)')).rejects.toMatchObject({ code: '42501' });
    });
  });
});

describe('[ENG-T8 P17.1] a rollback of 0046', () => {
  const [up = '', down = ''] = readFileSync(
    new URL(`../../../db/migrations/${V}_t8_page_record_core_claims.sql`, import.meta.url),
    'utf8',
  ).split('-- migrate:down');

  it('DOWN_0046_PAGE_RECORD tells the operator how many pages go out again: one recorded and not stamped counts, one that is both or only claimed does not', () => {
    const told = (): number =>
      Number(
        /^DOWN_0046_PAGE_RECORD SECURITY_DOWNGRADE: 0046 down forgets (\d+) sent pages, which go out again$/.exec(
          rollbackNotice((_db, q) => adminSql(q), '', V) ?? '',
        )?.[1],
      );
    const before = told();
    const [unstamped, both, claimed] = [newTicket(), newTicket(), newTicket()];
    adminSql(
      `INSERT INTO ops.ticket_page_sent (ticket_id, sent_at) VALUES ('${unstamped}', now()), ('${claimed}', NULL); ${markSql(both)}`,
    );
    expect(told()).toBe(before + 1);
  });

  it('down, then up again: the tables and the function go and come back, and the stamp is the one of 0045 in between', async () => {
    const id = newTicket();
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const objects = async (): Promise<string | undefined> =>
        (
          await s.query<{ v: string }>(
            `SELECT concat_ws(' ', to_regclass('ops.ticket_page_sent') IS NOT NULL, to_regclass('ops.core_job_claim') IS NOT NULL, to_regprocedure('ops.terminate_ops_session(integer)') IS NOT NULL) AS v`,
          )
        )[0]?.v;
      await s.query('BEGIN');
      try {
        await s.query(down);
        expect(await objects()).toBe('f f f');
        await s.query(markSql(id));
        await s.query(up);
        expect(await objects()).toBe('t t t');
      } finally {
        await s.query('ROLLBACK');
      }
    });
  });
});
