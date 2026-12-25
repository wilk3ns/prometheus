import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, runTx, type Database } from '@prometheus/db';
import {
  adminSql,
  itConnection,
  withRawLogin,
  withSuperuserSessions,
  type SuperuserSession,
} from '@prometheus/db/testing';
import {
  ALERT_CLAIM_MS,
  KyselyJobClaims,
  KyselyTicketAlertStore,
  TicketAlertDispatcher,
  type TicketAlertStore,
} from '../src/modules/ops/index.js';
import { opsApiLoginOptions } from './support/ops-api-it.js';
import { functionBefore } from './support/session-as.js';

/**
 * [ENG-T8 P17.1][ARCHITECT-P17-SPEC section 4 item 1, ARCHITECT-0045-C2-RULING N-1 to N-3] what guards paging and the scheduled jobs of the core is out of the reach of the ops-api login: it can neither hold a
 * claim nor keep a page that went out from being recorded. The locks are held by the REAL `ops_api_server` login, the core side runs as the real `app_core`, on two pools where two replicas matter.
 */
const V = '2026122500046';
const RUN = randomUUID().slice(0, 8);
const { user, password } = opsApiLoginOptions('it-p171', 1);
const OPS = { user, password: password ?? '' };
const CORE = { user: 'app_core', password: itConnection('app_core').password ?? '' };
/** The query of before 0046, for the controls. */
const OWED_BEFORE = `tg_alert_sent_at IS NULL AND status = 'OPEN' AND priority IN ('P0', 'P1')`;

let core: Database;
let secondReplica: Database;
let alerts: KyselyTicketAlertStore;
const created: string[] = [];

beforeAll(async () => {
  core = await connectAs('app_core', itConnection('app_core'));
  secondReplica = await connectAs('app_core', itConnection('app_core'));
  alerts = new KyselyTicketAlertStore(core);
});
afterAll(async () => {
  if (created.length > 0) {
    const ids = created.map((id) => `'${id}'`).join(', ');
    adminSql(
      `DELETE FROM ops.ticket_page_sent WHERE ticket_id IN (${ids}); DELETE FROM ops.discrepancy_ticket WHERE id IN (${ids})`,
    );
  }
  adminSql(`DELETE FROM ops.core_job_claim WHERE job LIKE 'it171-${RUN}%'`);
  await secondReplica?.destroy();
  await core?.destroy();
});

const keyOf = (id: string): string => `page:it171-${RUN}-${id}`;
/** Tickets of the core, `createdAt` first: older than whatever another file left, so they head the batch. */
const tickets = (count: number, createdAt = '2001-01-01'): string[] => {
  const ids = Array.from({ length: count }, () => randomUUID());
  created.push(...ids);
  adminSql(
    `INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, summary_struct, created_at, auto_resolvable) VALUES ${ids
      .map((id) => `('${id}', 'P0', 'IT_CORE', '${keyOf(id)}', '{}', '${createdAt}', true)`)
      .join(', ')}`,
  );
  return ids;
};
const newTicket = (): string => tickets(1)[0] ?? '';
const owed = async (id: string): Promise<boolean> =>
  (await alerts.unalerted(100_000)).some((t) => t.id === id);
const claimedAgo = (ids: readonly string[], ms: number): string =>
  adminSql(
    `UPDATE ops.ticket_page_sent SET claimed_at = now() - interval '${ms} milliseconds' WHERE ticket_id IN (${ids.map((id) => `'${id}'`).join(', ')})`,
  );
const recorded = (id: string): string =>
  adminSql(`SELECT count(*) FROM ops.ticket_page_sent WHERE ticket_id = '${id}' AND sent_at IS NOT NULL`);

/** One pass of the production dispatcher over the real batch of 20, narrowed to `mine` AFTER the batch was cut; returns the first eight digits of the tickets it paged. */
async function pass(mine: readonly string[], store: TicketAlertStore = alerts): Promise<string[]> {
  const sent: string[] = [];
  const dispatcher = new TicketAlertDispatcher({
    store: {
      unalerted: async (limit) => (await store.unalerted(limit)).filter((t) => mine.includes(t.id)),
      claim: (id) => store.claim(id),
      release: (id) => store.release(id),
      markAlerted: (id) => store.markAlerted(id),
    },
    sink: { send: (text) => (sent.push(/ticket ([0-9a-f]{8})/.exec(text)?.[1] ?? text), Promise.resolve()) },
    log: () => undefined,
  });
  await dispatcher.run().catch(() => undefined); // the control fails on every stamp
  return sent;
}
const short = (ids: readonly string[]): string[] => ids.map((id) => id.slice(0, 8));

describe('[ENG-T8 P17.1] test 1: 20 tickets whose rows the ops-api holds', () => {
  /** The store of before 0046, every claim window of the Valkey claim over: its batch, and the stamp of the 0045 body (its 1 s cut to 50 ms). */
  const before = (s: SuperuserSession): TicketAlertStore => ({
    unalerted: async (limit) =>
      (
        await s.query<{ id: string }>(
          `SELECT id FROM ops.discrepancy_ticket WHERE ${OWED_BEFORE} ORDER BY raised_by_ops, created_at, id LIMIT ${limit}`,
        )
      ).map((t) => ({ id: t.id, priority: 'P0', category: 'IT_CORE', rollCount: 1, raisedByOps: false })),
    claim: () => Promise.resolve(true),
    release: () => Promise.resolve(),
    markAlerted: async (id) => {
      await s.query('BEGIN');
      try {
        await s.query(functionBefore(V, 'ops.ticket_mark_alerted').replace(`'1s'`, `'50ms'`));
        await s.query(`SELECT ops.ticket_mark_alerted(ARRAY['${id}']::uuid[])`);
      } finally {
        await s.query('ROLLBACK');
      }
    },
  });

  it('each is paged once, in a pass of under 5 s, and the one behind them in the next pass, the claim windows over; CONTROL: with the 0045 body and its query the 20 are paged again and the one behind them never', async () => {
    const held = tickets(20);
    const behind = tickets(1, '2001-01-02')[0] ?? '';
    const mine = [...held, behind];
    await withRawLogin(OPS, async (ops) => {
      await ops.query('SET idle_in_transaction_session_timeout = 0');
      await ops.query('BEGIN');
      await ops.query(
        `SELECT 1 FROM ops.discrepancy_ticket WHERE id IN (${held.map((id) => `'${id}'`).join(', ')}) FOR UPDATE`,
      );
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const passes = [await pass(mine, before(s)), await pass(mine, before(s))];
        for (const sent of passes) expect(sent.sort()).toEqual(short(held).sort());
      });

      const from = performance.now();
      expect((await pass(mine)).sort()).toEqual(short(held).sort());
      expect(performance.now() - from, 'one pass over 20 held tickets').toBeLessThan(5_000);
      claimedAgo(held, ALERT_CLAIM_MS + 60_000);
      expect(await pass(mine)).toEqual(short([behind]));
      expect(await pass(mine)).toEqual([]);
      expect(
        adminSql(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE id IN (${held.map((id) => `'${id}'`).join(', ')}) AND tg_alert_sent_at IS NULL`,
        ),
      ).toBe('20');
      await ops.query('ROLLBACK');
    });
  }, 90_000);
});

describe('[ENG-T8 P17.1] tests 2 and 3: the claim of a page', () => {
  it('test 2: two replicas that sweep at the same moment page each of ten tickets once; CONTROL: without the claim they page more', async () => {
    const other = new KyselyTicketAlertStore(secondReplica);
    const mine = tickets(10);
    const sent = (await Promise.all([pass(mine), pass(mine, other)])).flat();
    expect(sent.sort()).toEqual(short(mine).sort());

    const unclaimed = tickets(10);
    const batch = await alerts.unalerted(20);
    const without = (store: KyselyTicketAlertStore): TicketAlertStore => ({
      unalerted: () => Promise.resolve(batch),
      claim: () => Promise.resolve(true),
      release: (id) => store.release(id),
      markAlerted: (id) => store.markAlerted(id),
    });
    const twice = await Promise.all([pass(unclaimed, without(alerts)), pass(unclaimed, without(other))]);
    expect(twice.flat()).toHaveLength(20);
  });

  it('test 3: a replica that dies between claim and send leaves the page unsent; no other replica sends it for two minutes, and then exactly one does', async () => {
    const id = newTicket();
    const unsent = async (): Promise<number> => (await alerts.counts()).unsentPages;
    const before = await unsent();
    expect(await alerts.claim(id)).toBe(true);
    // the process is gone
    expect(await owed(id)).toBe(false);
    expect(await pass([id])).toEqual([]);
    expect(await unsent()).toBe(before);
    claimedAgo([id], ALERT_CLAIM_MS - 5_000);
    expect(await owed(id)).toBe(false);
    expect(await alerts.claim(id)).toBe(false);
    claimedAgo([id], ALERT_CLAIM_MS + 1_000);
    expect(await owed(id)).toBe(true);
    expect(await pass([id])).toEqual(short([id]));
    expect(await unsent()).toBe(before - 1);
  });

  it('a claim given back is free at once, and a page that went out is claimed by nobody, whatever its claim says', async () => {
    const id = newTicket();
    expect(await alerts.claim(id)).toBe(true);
    await alerts.release(id);
    expect(await owed(id)).toBe(true);
    expect(await alerts.claim(id)).toBe(true);
    await alerts.markAlerted(id);
    await alerts.release(id);
    claimedAgo([id], ALERT_CLAIM_MS * 10);
    expect(await owed(id)).toBe(false);
    expect(await alerts.claim(id)).toBe(false);
  });

  it('a ticket stamped before 0046 has no record and is not paged again', async () => {
    const id = newTicket();
    adminSql(`UPDATE ops.discrepancy_ticket SET tg_alert_sent_at = now() WHERE id = '${id}'`);
    expect(await owed(id)).toBe(false);
  });
});

describe('[ENG-T8 P17.1] test 4, N-2: `lock_timeout` counts per wait, so short locks that follow each other keep a call waiting', () => {
  /** `during`, while two sessions of the login share-lock the ticket in turn, each for 700 ms, so that one of them always holds it. */
  const whileOpsTakesTurns = async <T>(id: string, during: () => Promise<T>): Promise<T> => {
    const over = { is: false };
    const turns = async (startAfter: number): Promise<void> =>
      withRawLogin(OPS, async (s) => {
        await sleep(startAfter);
        while (!over.is) {
          await s.query('BEGIN');
          await s.query(`SELECT 1 FROM ops.discrepancy_ticket WHERE id = '${id}' FOR SHARE`);
          await sleep(700);
          await s.query('COMMIT');
        }
      });
    const holders = [turns(0), turns(350)];
    try {
      await sleep(600);
      return await during();
    } finally {
      over.is = true;
      await Promise.all(holders);
    }
  };
  /** A statement as app_core with a lock_timeout of 1 s and a statement_timeout of 3 s: its error code, and how long it took. */
  const bounded = (statement: string): Promise<{ code: unknown; ms: number }> =>
    withRawLogin(CORE, async (s) => {
      await s.query(`SET lock_timeout = '1s'; SET statement_timeout = '3s'`);
      const from = performance.now();
      const code = await s.query(statement).then(
        () => 'DONE',
        (e: unknown) => (e as { code?: unknown }).code,
      );
      return { code, ms: performance.now() - from };
    });

  /** The body of 0046 before it skipped held rows (commit b856ec6a): it waited for the ticket, 1 s per lock. */
  const WAITING_BODY = `CREATE OR REPLACE FUNCTION ops.ticket_mark_alerted(p_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'ops', 'pg_temp'
    SET lock_timeout TO '1s'
    AS $$
DECLARE v_n integer;
BEGIN
  INSERT INTO ops.ticket_page_sent AS p (ticket_id, sent_at)
  SELECT DISTINCT i, now() FROM unnest(p_ids) AS i WHERE i IS NOT NULL
  ON CONFLICT (ticket_id) DO UPDATE SET sent_at = coalesce(p.sent_at, now());
  GET DIAGNOSTICS v_n = ROW_COUNT;
  BEGIN
    UPDATE ops.discrepancy_ticket SET tg_alert_sent_at = coalesce(tg_alert_sent_at, now()), updated_at = now()
     WHERE id = ANY (p_ids);
  EXCEPTION WHEN lock_not_available THEN
    NULL;
  END;
  RETURN v_n;
END $$`;
  const markSql = (id: string): string => `SELECT ops.ticket_mark_alerted(ARRAY['${id}']::uuid[])`;
  const stamped = (id: string): string =>
    adminSql(`SELECT tg_alert_sent_at IS NOT NULL FROM ops.discrepancy_ticket WHERE id = '${id}'`);

  it('the definer alone answers in under 1 s although the ticket row never comes free: the page is recorded, the ticket not stamped; free again, a second call stamps it', async () => {
    const id = newTicket();
    await whileOpsTakesTurns(id, async () => {
      const marked = await bounded(markSql(id));
      expect(marked.code).toBe('DONE');
      expect(marked.ms).toBeLessThan(1_000);
      expect([recorded(id), stamped(id)]).toEqual(['1', 'f']);
      expect(await owed(id)).toBe(false);
    });
    await alerts.markAlerted(id);
    expect([recorded(id), stamped(id)]).toEqual(['1', 't']);
  }, 30_000);

  it('CONTROL: the body that waits for the row runs into the statement timeout, and the record it wrote is gone with it', async () => {
    const id = newTicket();
    await whileOpsTakesTurns(id, () =>
      withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        await s.query('BEGIN');
        try {
          await s.query(WAITING_BODY);
          await s.query(`SET LOCAL statement_timeout = '3s'`);
          await s.query('SAVEPOINT called');
          const from = performance.now();
          await expect(s.query(markSql(id))).rejects.toMatchObject({ code: '57014' });
          expect(performance.now() - from).toBeGreaterThan(2_500);
          await s.query('ROLLBACK TO SAVEPOINT called');
          expect(await s.query(`SELECT 1 FROM ops.ticket_page_sent WHERE ticket_id = '${id}'`)).toEqual([]);
        } finally {
          await s.query('ROLLBACK');
        }
      }),
    );
    expect(await owed(id)).toBe(true);
  }, 30_000);

  it('ops.ticket_auto_resolve has no bound of its own: it waits past the 1 s of its caller to the statement timeout, changes nothing, and the page stays owed; free again, it resolves', async () => {
    const id = newTicket();
    const resolve = `SELECT ops.ticket_auto_resolve('${keyOf(id)}', 'IT_DONE')`;
    await whileOpsTakesTurns(id, async () => {
      const chained = await bounded(resolve);
      expect(chained.code).toBe('57014');
      expect(chained.ms).toBeGreaterThan(2_500);
      expect(await owed(id)).toBe(true);
    });
    expect((await bounded(resolve)).code).toBe('DONE');
    expect(await owed(id)).toBe(false);
  }, 30_000);
});

describe('[ENG-T8 P17.1] test 5, N-3: the second attempt of ops.raise_ticket', () => {
  const raise = (ticket: string, key: string): string =>
    `SELECT ops.raise_ticket('${ticket}', 'P0', 'IT_CORE', '${key}', NULL, NULL, NULL, NULL, '{}', false) AS id`;
  /** `second`, while another core transaction has raised the same key and not ended; then that one commits, and the next raise must find its ticket. */
  const whileTheFirstIsOpen = async (second: (key: string) => Promise<void>): Promise<void> => {
    const id = randomUUID();
    created.push(id);
    const key = keyOf(id);
    const visible = (): string =>
      adminSql(`SELECT string_agg(id::text, ',') FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}'`);
    await withRawLogin(CORE, async (first) => {
      await first.query('SET idle_in_transaction_session_timeout = 0');
      await first.query('BEGIN');
      await first.query(raise(id, key));
      await second(key);
      expect(visible()).toBe('');
      await first.query('COMMIT');
    });
    await withRawLogin(CORE, async (s) => {
      expect((await s.query<{ id: string }>(raise(randomUUID(), key))).rows[0]?.id).toBe(id);
    });
    expect(visible()).toBe(id);
  };

  it('gives up with 55P03 after its own 10 s when the raise it waits for never ends, and leaves no ticket; the first one, committed, is the ticket the next raise finds', async () => {
    await whileTheFirstIsOpen((key) =>
      withRawLogin(CORE, async (second) => {
        // the 10 s of the second attempt come after the 1 s of the first: past the statement timeout of the login, which would answer first
        await second.query('SET statement_timeout = 0');
        const from = performance.now();
        await expect(second.query(raise(randomUUID(), key))).rejects.toMatchObject({ code: '55P03' });
        const waited = performance.now() - from;
        expect(waited).toBeGreaterThan(10_500);
        expect(waited).toBeLessThan(14_000);
      }),
    );
  }, 30_000);

  it('at the settings of production the 10 s statement timeout answers first: DbBusyError (57014) after about 10 s, no ticket left, and the next raise after the commit finds the first ticket', async () => {
    await whileTheFirstIsOpen(async (key) => {
      const from = performance.now();
      await expect(
        runTx(core, 'DEFAULT', (trx) => sql.raw(raise(randomUUID(), key)).execute(trx)),
      ).rejects.toMatchObject({
        name: 'DbBusyError',
        failure: 'STATEMENT_TIMEOUT',
        cause: { code: '57014' },
      });
      const waited = performance.now() - from;
      expect(waited).toBeGreaterThan(9_500);
      expect(waited).toBeLessThan(10_900); // the 55P03 of the definer would come after 11 s
    });
  }, 30_000);
});

describe('[ENG-T8 P17.1] ops.core_job_claim: one replica runs a job per period', () => {
  const job = (name: string): string => `it171-${RUN}-${name}`;

  it('of ten claims at the same moment on two replicas one wins, and the next period belongs to one again', async () => {
    const first = new KyselyJobClaims(core);
    const second = new KyselyJobClaims(secondReplica);
    const race = async (): Promise<number> =>
      (
        await Promise.all(
          Array.from({ length: 10 }, (_v, i) => (i % 2 === 0 ? first : second).claim(job('race'), 60_000)),
        )
      ).filter(Boolean).length;
    expect(await race()).toBe(1);
    expect(await race()).toBe(0);
    adminSql(`UPDATE ops.core_job_claim SET claimed_until = now() WHERE job = '${job('race')}'`);
    expect(await race()).toBe(1);
  });

  it('a claim lasts as long as it says; one given back is free at once, and when the job last ran stays readable', async () => {
    const claims = new KyselyJobClaims(core);
    const row = (): string =>
      adminSql(
        `SELECT claimed_until - claimed_at || '|' || claimed_at FROM ops.core_job_claim WHERE job = '${job('period')}'`,
      );
    expect(await claims.claim(job('period'), 90_000)).toBe(true);
    const [length, claimedAt] = row().split('|');
    expect(length).toBe('00:01:30');
    expect(await claims.claim(job('period'), 90_000)).toBe(false);
    await claims.release(job('period'));
    expect(row().split('|')[1]).toBe(claimedAt);
    expect(await claims.claim(job('period'), 90_000)).toBe(true);
  });

  it('a name outside the closed charset is refused by the table', async () => {
    await expect(new KyselyJobClaims(core).claim('Job One', 1_000)).rejects.toMatchObject({ code: '23514' });
    await sql`SELECT 1`.execute(core);
  });
});
