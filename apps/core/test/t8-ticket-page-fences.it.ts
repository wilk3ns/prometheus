import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection, withSuperuserSessions } from '@prometheus/db/testing';
import { createUuidV7Generator, sha256Hex, systemClock } from '@prometheus/kernel';
import { KyselyTicketStore } from '../src/modules/admin/index.js';
import {
  CuratorRejectionWatch,
  KyselyAlertThrottle,
  KyselyRejectedRequestSource,
  KyselyTicketAlertStore,
  TicketAlertDispatcher,
  TicketIncidentSink,
  type IncidentKey,
} from '../src/modules/ops/index.js';
import { rollbackNotice } from '../../../scripts/db-rollback-preflights.mjs';
import { fileClock } from './support/it-isolation.js';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';
import { as, functionBefore } from './support/session-as.js';

/**
 * [ENG-T8][ARCHITECT-0045-RULING and its ADDENDUM][migration 0045] A page about a problem is cancelled only by a party it is not about. The ops-api side runs as the REAL `ops_api_server` login and the core
 * side as the real `app_core`, both over the code that runs in production; every rule stands beside the function or the query of before 0045 (the control).
 */
const V = '2026122400045';
/** In every key of this file: what the clean-up finds. */
const RUN = randomUUID().slice(0, 8);
const keyFor = (kind: string): string => `${kind}:it45-${RUN}-${randomUUID().slice(0, 8)}`;
const by = (login: string, statement: string): string =>
  `SET LOCAL SESSION AUTHORIZATION ${login}; ${statement}; RESET SESSION AUTHORIZATION`;
const raiseSql = (key: string, priority: string, category: string, autoResolvable = false): string =>
  `SELECT ops.raise_ticket(gen_random_uuid(), '${priority}', '${category}', '${key}', NULL, NULL, NULL, NULL, '{"by":"${category}"}', ${autoResolvable})`;
/** What was owed before 0045 (kysely-ticket-alert-store.ts at 6fe7b73e). */
const OWED_BEFORE = `tg_alert_sent_at IS NULL AND status = 'OPEN' AND priority IN ('P0', 'P1')`;

let it$: OpsApiIt;
let core: Database;
let alerts: KyselyTicketAlertStore;
let sink: TicketIncidentSink;
let adminId: string;
let clock: string;

beforeAll(async () => {
  clock = fileClock();
  it$ = await openOpsApiIt();
  core = await connectAs('app_core', itConnection('app_core'));
  alerts = new KyselyTicketAlertStore(core);
  sink = new TicketIncidentSink(core, createUuidV7Generator(systemClock));
  adminId = (await it$.admin('SUPER_ADMIN')).id;
});
afterAll(async () => {
  // no page and no open ticket for the next file, the tickets the watch raised for the outcomes of earlier files included
  adminSql(
    `DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE '%:it45-${RUN}-%' OR created_at >= '${clock}'::timestamptz`,
  );
  await core?.destroy();
  await it$?.close();
});

const run = async (db: Database, statement: string): Promise<void> => {
  await sql.raw(statement).execute(db);
};
/** The id a raise answers with. */
const raisedId = async (db: Database, statement: string): Promise<string> => {
  const id = (await sql.raw<{ raise_ticket: string | null }>(statement).execute(db)).rows[0]?.raise_ticket;
  if (id == null) throw new Error('the raise answered no id');
  return id;
};
type Origin = 'core' | 'ops';
const raisedBy = (origin?: Origin): string =>
  origin === undefined ? 'true' : origin === 'ops' ? 'raised_by_ops' : 'NOT raised_by_ops';
/** The newest ticket of a key (and origin), as text. */
const ticket = (key: string, origin?: Origin): string =>
  adminSql(
    `SELECT concat_ws(' ', priority, category, status, coalesce(assignee_admin_id::text, '-'), tg_digest_roll_count, CASE WHEN raised_by_ops THEN 'ops' ELSE 'core' END, summary_struct->>'by')
       FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND ${raisedBy(origin)} ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
const idOf = (key: string, origin?: Origin): string =>
  adminSql(
    `SELECT id FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND ${raisedBy(origin)} ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
const owed = async (key: string, origin?: Origin): Promise<boolean> => {
  const id = idOf(key, origin);
  return (await alerts.unalerted(100_000)).some((t) => t.id === id);
};
const owedBefore = (key: string): string =>
  adminSql(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND ${OWED_BEFORE}`);
const claimSql = (key: string): string =>
  `UPDATE ops.discrepancy_ticket SET status = 'IN_PROGRESS', assignee_admin_id = '${adminId}', updated_at = now() WHERE dedupe_key = '${key}' AND status = 'OPEN'`;
const closeSql = (key: string): string =>
  `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolution_note = 'DONE', resolved_by_admin_id = '${adminId}', resolved_at = now(), updated_at = now() WHERE dedupe_key = '${key}' AND status IN ('OPEN', 'IN_PROGRESS')`;
const autoResolveSql = (key: string): string => `SELECT ops.ticket_auto_resolve('${key}', 'IT_DONE')`;
/** The dispatcher of production over the tickets of `key` alone: the pages it sends. */
const pagesFor = async (key: string): Promise<number> => {
  const id = idOf(key);
  const dispatcher = new TicketAlertDispatcher({
    store: {
      unalerted: async () => (await alerts.unalerted(100_000)).filter((t) => t.id === id),
      claim: (ticketId) => alerts.claim(ticketId),
      release: (ticketId) => alerts.release(ticketId),
      markAlerted: (ticketId) => alerts.markAlerted(ticketId),
    },
    sink: { send: () => Promise.resolve() },
    log: () => undefined,
  });
  return (await dispatcher.run()).sent;
};

describe('[ENG-T8][0045-1][0045-2][0045-3][0045-8] what cancels a page', () => {
  it.each([
    ['claims it', claimSql],
    ['closes it', closeSql],
    ['calls ops.ticket_auto_resolve', autoResolveSql],
  ])(
    'test 1: the core raises a P0 and the ops-api %s before the sweep: the page is owed and sent once; CONTROL: the query of before 0045 finds nothing',
    async (_what, move) => {
      const key = keyFor('moved');
      await run(core, raiseSql(key, 'P0', 'IT_CORE', true));
      await run(it$.db, move(key));
      expect(ticket(key)).not.toContain(' OPEN ');
      expect(owedBefore(key)).toBe('0');
      expect(await owed(key)).toBe(true);
      expect(await pagesFor(key)).toBe(1);
      expect(await owed(key)).toBe(false);
      expect(await pagesFor(key)).toBe(0);
    },
  );

  it('test 2: a ticket the core resolves itself before the sweep is not paged', async () => {
    const key = keyFor('self-resolved');
    await run(core, raiseSql(key, 'P1', 'IT_CORE', true));
    expect(await owed(key)).toBe(true);
    expect(await sink.resolve(key as IncidentKey, 'IT_DONE')).toBe(1);
    expect(await owed(key)).toBe(false);
  });

  it('test 3: a ticket the ops-api raised and closed before the sweep is not paged', async () => {
    const key = keyFor('ops-own');
    await run(it$.db, raiseSql(key, 'P1', 'IT_OPS'));
    expect(await owed(key)).toBe(true);
    await run(it$.db, closeSql(key));
    expect(ticket(key)).toContain(' RESOLVED ');
    expect(await owed(key)).toBe(false);
  });

  it('test 8: a page stays owed for 24 hours after the ops-api moved its ticket (CONTROL: 23 hours), and not after 25', async () => {
    const key = keyFor('late');
    await run(core, raiseSql(key, 'P0', 'IT_CORE'));
    await run(it$.db, closeSql(key));
    const moved = (hours: number): string =>
      adminSql(
        `UPDATE ops.discrepancy_ticket SET ops_moved_unpaged_at = now() - interval '${hours} hours' WHERE dedupe_key = '${key}'`,
      );
    moved(23);
    expect(await owed(key)).toBe(true);
    moved(25);
    expect(await owed(key)).toBe(false);
  });

  it('the preflight of the 0045 rollback tells the operator how many owed pages it drops; one already sent is not counted, and another version says nothing', async () => {
    const told = (): number =>
      Number(
        /^0045 down drops (\d+) owed pages$/.exec(rollbackNotice((_db, q) => adminSql(q), '', V) ?? '')?.[1],
      );
    const before = told();
    const key = keyFor('rollback');
    await run(core, raiseSql(key, 'P0', 'IT_CORE'));
    expect(told()).toBe(before);
    await run(it$.db, claimSql(key));
    expect(told()).toBe(before + 1);
    expect(await pagesFor(key)).toBe(1);
    expect(told()).toBe(before);
    expect(rollbackNotice(() => '9', '', '2026122400044')).toBeUndefined();
  });

  it('test 9: 25 older P0 of the ops-api do not push a P1 of the core out of the batch of 20; CONTROL: ordered by age alone they do', async () => {
    const mine = keyFor('core-late');
    const flood = Array.from({ length: 25 }, () => keyFor('flood'));
    for (const key of flood) await run(it$.db, raiseSql(key, 'P0', 'IT_OPS'));
    await run(core, raiseSql(mine, 'P1', 'IT_CORE'));
    // older than whatever another file left
    adminSql(
      `UPDATE ops.discrepancy_ticket SET created_at = '2001-01-01' WHERE dedupe_key IN (${flood.map((k) => `'${k}'`).join(', ')}); UPDATE ops.discrepancy_ticket SET created_at = '2001-01-02' WHERE dedupe_key = '${mine}'`,
    );
    expect((await alerts.unalerted(20)).map((t) => t.id)).toContain(idOf(mine));
    expect(
      adminSql(
        `SELECT count(*) FROM (SELECT dedupe_key FROM ops.discrepancy_ticket WHERE ${OWED_BEFORE} ORDER BY created_at, id LIMIT 20) t WHERE t.dedupe_key = '${mine}'`,
      ),
    ).toBe('0');
  });
});

/** `ops.raise_ticket` and its index as they were before 0045, for a control inside a rolled-back transaction (the older index cannot hold the twins of this file). */
const RAISE_BEFORE = [
  `DELETE FROM ops.discrepancy_ticket; DROP INDEX ops.uq_ops_ticket_open_dedupe`,
  `CREATE UNIQUE INDEX uq_ops_ticket_open_dedupe ON ops.discrepancy_ticket (dedupe_key) WHERE status IN ('OPEN','IN_PROGRESS')`,
  functionBefore(V, 'ops.raise_ticket'),
].join('; ');

describe('[ENG-T8][0045-4][0045-5][0045-6][0045-7] a dedupe key the ops-api holds', () => {
  it('test 4: the P0 of the core stands beside the P2 the ops-api raised under its key, OPEN and owed, and the P2 stays as it was; CONTROL: before 0045 there is only the P2 that nobody is told about', async () => {
    const key = keyFor('ops-l0-hogged');
    await run(it$.db, raiseSql(key, 'P2', 'IT_OPS', true));
    await sink.raise({
      priority: 'P0',
      category: 'OPS_L0_HOGGED',
      dedupeKey: key as IncidentKey,
      summary: { heldSamples: 9, windowSamples: 10 },
    });
    expect(ticket(key, 'core')).toBe('P0 OPS_L0_HOGGED OPEN - 1 core');
    expect(ticket(key, 'ops')).toBe('P2 IT_OPS OPEN - 1 ops IT_OPS');
    expect(await owed(key, 'core')).toBe(true);

    const squat = keyFor('ops-l0-hogged');
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const setup = [
        RAISE_BEFORE,
        by('ops_api_server', raiseSql(squat, 'P2', 'IT_OPS')),
        by('app_core', raiseSql(squat, 'P0', 'OPS_L0_HOGGED')),
      ].join('; ');
      const after = (what: string): string =>
        `SELECT ${what} AS v FROM ops.discrepancy_ticket WHERE dedupe_key = '${squat}'`;
      expect(await as(s, 'app_core', after(`string_agg(priority || ' ' || category, ',')`), { setup })).toBe(
        'P2 IT_OPS',
      );
      expect(await as(s, 'app_core', after(`count(*) FILTER (WHERE ${OWED_BEFORE})::text`), { setup })).toBe(
        '0',
      );
    });
  });

  it('test 5: a squatted ticket the ops-api also claimed stays its own; the raise of the core answers with the id of a new one, OPEN, nobody’s and owed', async () => {
    const key = keyFor('claimed-squat');
    const squat = await raisedId(it$.db, raiseSql(key, 'P1', 'IT_OPS'));
    await run(it$.db, claimSql(key));
    const id = await raisedId(core, raiseSql(key, 'P1', 'IT_CORE'));
    expect(id).not.toBe(squat);
    expect(idOf(key, 'core')).toBe(id);
    expect(ticket(key, 'core')).toBe('P1 IT_CORE OPEN - 1 core IT_CORE');
    expect(ticket(key, 'ops')).toBe(`P1 IT_OPS IN_PROGRESS ${adminId} 1 ops IT_OPS`);
    expect(await owed(key, 'core')).toBe(true);
  });

  it('test 6: ops.raise_ticket_once is not silenced by a closed ticket of the ops-api; CONTROLS: a closed ticket of the core still silences it, and before 0045 the ops-api’s did too', async () => {
    const once = (key: string): string =>
      `SELECT coalesce(ops.raise_ticket_once(gen_random_uuid(), 'P1', 'IT_CORE', '${key}', '{"by":"IT_CORE"}')::text, 'NULL') AS v`;
    const answer = async (key: string): Promise<string | undefined> =>
      (await sql.raw<{ v: string }>(once(key)).execute(core)).rows[0]?.v;
    const key = keyFor('once');
    await run(it$.db, raiseSql(key, 'P2', 'IT_OPS'));
    await run(it$.db, closeSql(key));
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'app_core', once(key), { setup: functionBefore(V, 'ops.raise_ticket_once') })).toBe(
        'NULL',
      );
    });
    expect(await answer(key)).toMatch(/^[0-9a-f-]{36}$/);
    expect(await owed(key)).toBe(true);

    await run(it$.db, closeSql(key));
    expect(await answer(key)).toBe('NULL');
  });

  it('test 7: a raise of the ops-api under the key of a core ticket is a ticket of its own: the counter, priority, category and summary of the core’s stay', async () => {
    const key = keyFor('rolled');
    await run(core, raiseSql(key, 'P0', 'IT_CORE'));
    await run(it$.db, raiseSql(key, 'P2', 'IT_OPS'));
    expect(ticket(key, 'core')).toBe('P0 IT_CORE OPEN - 1 core IT_CORE');
    expect(ticket(key, 'ops')).toBe('P2 IT_OPS OPEN - 1 ops IT_OPS');
    expect(await owed(key, 'core')).toBe(true);
    // two raises of one side are one ticket, counted
    const own = keyFor('rolled-own');
    await run(it$.db, raiseSql(own, 'P1', 'IT_OPS'));
    await run(it$.db, raiseSql(own, 'P0', 'IT_AGAIN'));
    expect(ticket(own)).toBe('P1 IT_OPS OPEN - 2 ops IT_OPS');
  });

  it('the login writes neither who raised a ticket, nor when it was moved, nor when it was paged', async () => {
    const key = keyFor('columns');
    await run(core, raiseSql(key, 'P0', 'IT_CORE'));
    for (const set of ['raised_by_ops = true', 'ops_moved_unpaged_at = NULL', 'tg_alert_sent_at = now()'])
      await expect(
        run(it$.db, `UPDATE ops.discrepancy_ticket SET ${set} WHERE dedupe_key = '${key}'`),
        set,
      ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('[ENG-T8][0045-14] the back office’s own claim and close', () => {
  const store = new KyselyTicketStore();
  const ALL = { kind: 'ALL' } as const;

  it('test 14: KyselyTicketStore claims and closes as the ops-api login, and the P0 of the core it moved is still owed', async () => {
    const claimed = keyFor('store-claim');
    await run(core, raiseSql(claimed, 'P0', 'IT_CORE'));
    const input = { ticketId: idOf(claimed), adminId };
    expect(await it$.store.atomically((tx) => store.claim(tx.scope, ALL, input))).toEqual({
      kind: 'DONE',
      before: 'OPEN',
      after: 'IN_PROGRESS',
    });
    expect(await owed(claimed)).toBe(true);
    const close = (ticketId: string) =>
      it$.store.atomically((tx) =>
        store.close(tx.scope, ALL, { ticketId, adminId, to: 'RESOLVED', noteCode: 'IT_DONE' }),
      );
    expect(await close(idOf(claimed))).toMatchObject({ kind: 'DONE', before: 'IN_PROGRESS' });
    expect(await owed(claimed)).toBe(true);

    const closed = keyFor('store-close');
    await run(core, raiseSql(closed, 'P0', 'IT_CORE'));
    expect(await close(idOf(closed))).toMatchObject({ kind: 'DONE', before: 'OPEN' });
    expect(await owed(closed)).toBe(true);
  });
});

describe('[ENG-T8][0045-10] trg_webauthn_challenge_delete_guard: the login deletes what its purge deletes', () => {
  const shas: string[] = [];
  afterAll(() => {
    adminSql(
      `DELETE FROM ops.admin_webauthn_challenge WHERE challenge_sha256 IN (${shas.map((s) => `'${s}'`).join(', ')})`,
    );
  });
  /** A step-up challenge that expired, and was consumed if `consumed` says so, that long ago. */
  const challenge = (expired: string, consumed?: string): string => {
    const sha = sha256Hex(randomUUID());
    shas.push(sha);
    adminSql(
      `SET LOCAL session_replication_role = replica; INSERT INTO ops.admin_webauthn_challenge (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, created_at, expires_at, consumed_at)
         VALUES ('${sha}', '${adminId}', 'STEP_UP', 'IT_PURGE', repeat('a', 64), now() - interval '${expired}' - interval '60 seconds', now() - interval '${expired}', ${consumed === undefined ? 'NULL' : `now() - interval '${consumed}'`})`,
    );
    return sha;
  };
  const drop = (sha: string): string =>
    `DELETE FROM ops.admin_webauthn_challenge WHERE challenge_sha256 = '${sha}'`;
  const left = (...of: readonly string[]): string =>
    adminSql(
      `SELECT count(*) FROM ops.admin_webauthn_challenge WHERE challenge_sha256 IN (${of.map((s) => `'${s}'`).join(', ')})`,
    );

  it('test 10: a live challenge, one expired for 59 minutes and one consumed a day ago are refused; CONTROLS: the purge of production takes the two-hour-old and the 31-day-old, and without the guard each is deleted', async () => {
    const kept = {
      live: challenge('-60 seconds'),
      'just expired': challenge('59 minutes'),
      'consumed a day ago': challenge('1 day', '1 day 10 seconds'),
      'consumed 29 days ago': challenge('29 days', '29 days 10 seconds'),
    };
    for (const [what, sha] of Object.entries(kept)) {
      await expect(run(it$.db, drop(sha)), what).rejects.toMatchObject({
        code: '42501',
        message: 'CHALLENGE_DELETE_FORBIDDEN',
      });
      await withSuperuserSessions(1, async ([s]) => {
        if (s === undefined) throw new Error('no session');
        const setup = 'DROP TRIGGER trg_webauthn_challenge_delete_guard ON ops.admin_webauthn_challenge';
        expect(await as(s, 'ops_api_server', `${drop(sha)} RETURNING 'GONE' AS v`, { setup }), what).toBe(
          'GONE',
        );
      });
    }
    const stale = [challenge('2 hours'), challenge('31 days', '31 days 10 seconds')];
    expect(await it$.store.purgeStaleChallenges()).toBeGreaterThanOrEqual(2);
    expect(left(...stale)).toBe('0');
    expect(left(...Object.values(kept))).toBe('4');
  });
});

describe('[ENG-T8][0045-16] the curator rejection watch, in the core', () => {
  const watch = (): CuratorRejectionWatch =>
    new CuratorRejectionWatch(new KyselyRejectedRequestSource(core), sink, () => undefined);
  const rejected = (): { id: string; key: string } => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO wiki.curator_request_outcome (request_id, outcome, detail_code) VALUES ('${id}', 'REJECTED_STEP_UP', 'PAYLOAD_HASH_MISMATCH')`,
    );
    return { id, key: `wiki-step-up-rejected:${id}` };
  };
  const count = (key: string): string =>
    adminSql(
      `SELECT count(*) || ' ' || count(*) FILTER (WHERE NOT raised_by_ops AND status = 'OPEN') FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}'`,
    );

  it('test 16: a ticket the ops-api raised under the key, open or closed, does not stop the page about it: one ticket of the core, OPEN and owed, and the ops-api’s stays as it was; CONTROL: a ticket of the core does, and the query of before 0045 finds neither', async () => {
    await watch().tick(); // what earlier files left
    const open = rejected();
    await run(it$.db, raiseSql(open.key, 'P2', 'WIKI_STEP_UP_REJECTED'));
    const closed = rejected();
    await run(it$.db, raiseSql(closed.key, 'P2', 'WIKI_STEP_UP_REJECTED'));
    await run(it$.db, closeSql(closed.key));
    const known = rejected();
    await run(core, raiseSql(known.key, 'P1', 'WIKI_STEP_UP_REJECTED'));
    for (const { id, key } of [open, closed])
      expect(
        adminSql(
          `SELECT count(*) FROM wiki.curator_request_outcome o WHERE o.request_id = '${id}' AND NOT EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = '${key}')`,
        ),
      ).toBe('0');

    expect(await watch().tick()).toBe(2);
    expect(count(open.key)).toBe('2 1');
    expect(count(closed.key)).toBe('2 1');
    expect(ticket(open.key, 'ops')).toBe('P2 WIKI_STEP_UP_REJECTED OPEN - 1 ops WIKI_STEP_UP_REJECTED');
    expect(ticket(closed.key, 'ops')).toBe('P2 WIKI_STEP_UP_REJECTED RESOLVED - 1 ops WIKI_STEP_UP_REJECTED');
    for (const { key } of [open, closed]) {
      expect(
        adminSql(
          `SELECT priority || ' ' || category FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND NOT raised_by_ops`,
        ),
      ).toBe('P1 WIKI_STEP_UP_REJECTED');
      expect(
        (await alerts.unalerted(100_000)).filter(
          (t) =>
            t.id ===
            adminSql(
              `SELECT id FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND NOT raised_by_ops`,
            ),
        ),
      ).toHaveLength(1);
    }
    expect(
      adminSql(`SELECT tg_digest_roll_count FROM ops.discrepancy_ticket WHERE dedupe_key = '${known.key}'`),
    ).toBe('1');
    expect(await watch().tick()).toBe(0);
  });
});

/** `during`, while a session of the real ops-api login holds what `hold` took and never commits. */
const whileOpsHolds = <T>(hold: string, during: () => Promise<T>): Promise<T> =>
  it$.db.connection().execute(async (session) => {
    await run(session, 'BEGIN');
    try {
      await run(session, hold);
      return await during();
    } finally {
      await run(session, 'ROLLBACK; SELECT pg_advisory_unlock_all()');
    }
  });
const lockRow = (key: string): string =>
  `SELECT 1 FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' FOR UPDATE`;

describe('[ENG-T8][0045-18][0045-22] a lock the ops-api holds does not keep the core from paging', () => {
  const openOfCore = (key: string): string =>
    adminSql(
      `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND NOT raised_by_ops AND status = 'OPEN'`,
    );
  const once = (key: string): string =>
    `SELECT ops.raise_ticket_once(gen_random_uuid(), 'P0', 'IT_CORE', '${key}', '{}') AS raise_ticket`;

  // CONTROL (.f45-logs/lock-probe-95259fb7.txt): at 95259fb7 each of the four ended with 57014 after 3 s, and the first three left no ticket of the core
  it.each([
    [
      'P-A: an uncommitted raise under the key',
      undefined,
      (k: string) => raiseSql(k, 'P2', 'IT_OPS'),
      undefined,
    ],
    [
      'P-B: the row of its own ticket under the key',
      ['ops', (k: string) => raiseSql(k, 'P2', 'IT_OPS')],
      lockRow,
      undefined,
    ],
    [
      'P-C: the advisory lock of the older raise_ticket_once',
      undefined,
      (k: string) => `SELECT pg_advisory_lock(hashtextextended('ticket-once:${k}', 0))`,
      once,
    ],
    [
      'P-D: an uncommitted close of the core’s ticket',
      ['core', (k: string) => raiseSql(k, 'P0', 'IT_CORE')],
      closeSql,
      undefined,
    ],
  ] as const)(
    'test 18, %s: the raise of the core answers within 3 s, and its ticket is open',
    async (_form, before, hold, raise) => {
      const key = keyFor('held');
      if (before !== undefined) await run(before[0] === 'ops' ? it$.db : core, before[1](key));
      const id = await whileOpsHolds(hold(key), async () => {
        const answered = await core.transaction().execute(async (tx) => {
          await run(tx, `SET LOCAL statement_timeout = '3s'`);
          return raisedId(tx, (raise ?? ((k: string) => raiseSql(k, 'P0', 'IT_CORE')))(key));
        });
        expect(openOfCore(key)).toBe('1');
        return answered;
      });
      expect(idOf(key, 'core')).toBe(id);
      expect(await owed(key, 'core')).toBe(true);
    },
  );

  it('test 18, P-E: a raise of the core waits for another one of the core that commits after 2 s: one ticket, counted twice, and the lock_timeout of the caller is what it was', async () => {
    const key = keyFor('two-cores');
    const first = core.connection().execute(async (session) => {
      await run(session, `BEGIN; ${raiseSql(key, 'P0', 'IT_CORE')}`);
      await sleep(2000);
      await run(session, 'COMMIT');
    });
    await sleep(300);
    const second = await core.transaction().execute(async (tx) => {
      await run(tx, `SET LOCAL lock_timeout = '200ms'`);
      const id = await raisedId(tx, raiseSql(key, 'P0', 'IT_CORE'));
      const shown = await sql.raw<{ lock_timeout: string }>('SHOW lock_timeout').execute(tx);
      return { id, lockTimeout: shown.rows[0]?.lock_timeout };
    });
    await first;
    expect(second).toEqual({ id: idOf(key), lockTimeout: '200ms' });
    expect(openOfCore(key)).toBe('1');
    expect(ticket(key)).toBe('P0 IT_CORE OPEN - 2 core IT_CORE');
  });

  it('test 22: the stamp of a ticket whose row the ops-api holds gives up after about 1 s (CONTROL: 10.3 s at 95259fb7, the statement timeout), and stamps it once the lock is gone (since 0046 it no longer fails the caller: t8-page-record-ddl.it.ts)', async () => {
    const key = keyFor('stamp');
    const id = await raisedId(core, raiseSql(key, 'P0', 'IT_CORE'));
    const waited = await whileOpsHolds(lockRow(key), async () => {
      const from = performance.now();
      await alerts.markAlerted(id);
      return performance.now() - from;
    });
    expect(waited).toBeGreaterThan(900);
    expect(waited).toBeLessThan(3000);
    expect(owedBefore(key)).toBe('1');
    await alerts.markAlerted(id);
    expect(owedBefore(key)).toBe('0');
    expect(await owed(key)).toBe(false);
  });
});

describe('[ENG-T8][0045-20] the page budget of the ops-api', () => {
  const emptyBuckets = (): string => adminSql('DELETE FROM ops.alert_throttle_bucket');
  const student = randomUUID();
  const other = randomUUID();
  /**
   * The throttle counts in windows of ten minutes of the database's `now()`, so a window that turned over inside a test would start its count again. Its statements run here on one connection where `now()`
   * is this function first: one instant, the middle of the window the file started in, for every test of the block.
   */
  const CLOCK = `it45_clock_${RUN}`;
  const atPinnedClock = <T>(work: (db: Database) => Promise<T>): Promise<T> =>
    core.connection().execute(async (one) => {
      await run(one, `SET search_path TO ${CLOCK}, pg_catalog`);
      try {
        return await work(one);
      } finally {
        await run(one, 'RESET search_path');
      }
    });
  beforeAll(() => {
    const middle = adminSql(
      `SELECT date_bin('10 minutes', now(), '2000-01-01'::timestamptz) + interval '5 minutes'`,
    );
    adminSql(
      `CREATE SCHEMA ${CLOCK}; GRANT USAGE ON SCHEMA ${CLOCK} TO app_core;
       CREATE FUNCTION ${CLOCK}.now() RETURNS timestamptz LANGUAGE sql STABLE SET search_path TO 'pg_catalog', 'pg_temp' AS $$ SELECT '${middle}'::timestamptz $$`,
    );
    for (const id of [student, other]) {
      const hex = id.replaceAll('-', '');
      adminSql(
        `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac)
           VALUES ('${id}', 'it45.${hex}@example.test', '${hex}${'c'.repeat(32)}', '${hex}${'d'.repeat(32)}')`,
      );
    }
  });
  beforeEach(emptyBuckets);
  afterAll(() => {
    emptyBuckets();
    adminSql(`DROP SCHEMA IF EXISTS ${CLOCK} CASCADE`);
    for (const table of ['ops.discrepancy_ticket WHERE applicant_id', 'identity.applicant WHERE id'])
      adminSql(`DELETE FROM ${table} IN ('${student}', '${other}')`);
  });

  /** Raises a P1 as `origin` (about `applicantId`) and asks the throttle about it as the dispatcher does: the row of the store, whole. */
  const verdictOn = async (
    origin: Origin,
    applicantId?: string,
    category = 'IT_BUDGET',
    onceRaised: (key: string, decide: () => Promise<string>) => Promise<string> = (_key, decide) => decide(),
  ): Promise<string> => {
    const key = keyFor('budget');
    const id = await raisedId(
      origin === 'ops' ? it$.db : core,
      raiseSql(key, 'P1', category).replace('NULL', applicantId === undefined ? 'NULL' : `'${applicantId}'`),
    );
    const asked = (await alerts.unalerted(100_000)).find((t) => t.id === id);
    if (asked === undefined) throw new Error('the page is not owed');
    return onceRaised(key, () => atPinnedClock((db) => new KyselyAlertThrottle(db).decide(asked)));
  };
  const bucket = (scopeKey: string): string =>
    adminSql(
      `SELECT sent_count || '/' || suppressed_count FROM ops.alert_throttle_bucket WHERE scope = 'GLOBAL_NON_P0' AND scope_key = '${scopeKey}'`,
    );

  it('test 20: five P1 of the ops-api leave the budget of the core whole; CONTROL: five of the core use it up', async () => {
    for (let n = 0; n < 5; n += 1) expect(await verdictOn('ops')).toBe('SEND');
    expect(await verdictOn('ops')).toBe('SUPPRESS');
    expect(await verdictOn('core')).toBe('SEND');
    expect([bucket('ops'), bucket('*')]).toEqual(['5/1', '1/0']);

    emptyBuckets();
    for (let n = 0; n < 5; n += 1) expect(await verdictOn('core')).toBe('SEND');
    expect(await verdictOn('core')).toBe('SUPPRESS');
  });

  it('test 20: a P1 of the ops-api about a student does not hold back the next one of the core about them; CONTROL: one of the core does', async () => {
    expect(await verdictOn('ops', student)).toBe('SEND');
    expect(await verdictOn('core', student)).toBe('SEND');
    expect(await verdictOn('core', other)).toBe('SEND');
    expect(await verdictOn('core', other)).toBe('SUPPRESS');
  });

  it('test 20: a failed page and a sent digest change the bucket of the ticket, not the other one', async () => {
    expect(await verdictOn('ops')).toBe('SEND');
    expect(await verdictOn('core')).toBe('SEND');
    await atPinnedClock((db) =>
      new KyselyAlertThrottle(db).giveBack({
        id: randomUUID(),
        priority: 'P1',
        category: 'IT_BUDGET',
        raisedByOps: true,
      }),
    );
    expect([bucket('ops'), bucket('*')]).toEqual(['0/0', '1/0']);

    adminSql(
      `UPDATE ops.alert_throttle_bucket SET suppressed_count = 3, digest_due_at = CASE scope_key WHEN 'ops' THEN ${CLOCK}.now() - interval '1 second' ELSE ${CLOCK}.now() + interval '1 hour' END`,
    );
    const digests: string[] = [];
    const send = (text: string): Promise<void> => (digests.push(text), Promise.resolve());
    const sendDue = (): Promise<number> =>
      atPinnedClock((db) => new KyselyAlertThrottle(db).sendDueDigests(send));
    expect(await sendDue()).toBe(1);
    expect(await sendDue()).toBe(0);
    expect(digests).toHaveLength(1);
    expect(
      adminSql(
        `SELECT string_agg(scope_key, ',') FROM ops.alert_throttle_bucket WHERE digest_sent_at IS NOT NULL`,
      ),
    ).toBe('ops');
  });

  it('[P17.1] test 6: what the core says about the ops plane is held back by no budget and uses none: seven refused step-ups page, and five other P1 of the core after them; CONTROL: seven of any other category use the budget up', async () => {
    for (let n = 0; n < 7; n += 1)
      expect(await verdictOn('core', undefined, 'WIKI_STEP_UP_REJECTED')).toBe('SEND');
    expect(bucket('*')).toBe('');
    await atPinnedClock((db) =>
      new KyselyAlertThrottle(db).giveBack({
        id: randomUUID(),
        priority: 'P1',
        category: 'WIKI_STEP_UP_REJECTED',
        raisedByOps: false,
      }),
    );
    for (let n = 0; n < 5; n += 1) expect(await verdictOn('core')).toBe('SEND');
    expect(await verdictOn('core')).toBe('SUPPRESS');
    expect(await verdictOn('core', undefined, 'OPS_L0_HOLDER_TERMINATED')).toBe('SEND');
    expect(bucket('*')).toBe('5/1');

    emptyBuckets();
    const control: string[] = [];
    for (let n = 0; n < 7; n += 1) control.push(await verdictOn('core', undefined, 'IT_OTHER'));
    expect(control.filter((v) => v === 'SUPPRESS')).toHaveLength(2);
  });

  it('[P17.1] test 6: the ops-api cannot buy that by naming the category: its own ticket counts in its own budget', async () => {
    const verdicts: string[] = [];
    for (let n = 0; n < 6; n += 1) verdicts.push(await verdictOn('ops', undefined, 'WIKI_STEP_UP_REJECTED'));
    expect(verdicts.at(-1)).toBe('SUPPRESS');
    expect(bucket('ops')).toBe('5/1');
  });

  it('[P17.1] a page held back for the digest is settled although the ops-api holds its ticket', async () => {
    for (let n = 0; n < 5; n += 1) expect(await verdictOn('core')).toBe('SEND');
    let heldKey = '';
    const verdict = await verdictOn('core', undefined, 'IT_BUDGET', (key, decide) => {
      heldKey = key;
      return whileOpsHolds(lockRow(key), decide);
    });
    expect(verdict).toBe('SUPPRESS');
    expect(owedBefore(heldKey)).toBe('1');
    expect(await owed(heldKey)).toBe(false);
    expect(bucket('*')).toBe('5/1');
  });

  it('test 20: the table takes the global budgets of the two origins and no third', async () => {
    const add = (scopeKey: string): Promise<void> =>
      run(
        core,
        `INSERT INTO ops.alert_throttle_bucket (scope, scope_key, window_start) VALUES ('GLOBAL_NON_P0', '${scopeKey}', now())`,
      );
    await add('*');
    await add('ops');
    for (const third of ['OPS', '', randomUUID()])
      await expect(add(third), third).rejects.toMatchObject({
        code: '23514',
        constraint: 'chk_throttle_scope_key',
      });
  });
});

describe('[ENG-T8][0045-21] down and up again', () => {
  const [up = '', down = ''] = readFileSync(
    new URL('../../../db/migrations/2026122400045_t8_ticket_page_fences.sql', import.meta.url),
    'utf8',
  ).split('-- migrate:down');

  it('test 21: with an open ticket of each origin under one key the down succeeds: the ops-api’s is DISMISSED, its bucket is gone and the older constraint is back; CONTROL: the older index alone refuses the pair', async () => {
    const key = keyFor('twins');
    const alone = keyFor('alone');
    await run(it$.db, raiseSql(key, 'P2', 'IT_OPS'));
    await run(core, raiseSql(key, 'P0', 'IT_CORE'));
    await run(it$.db, raiseSql(alone, 'P2', 'IT_OPS'));
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const one = async (query: string): Promise<string | undefined> =>
        (await s.query<{ v: string }>(query))[0]?.v;
      const state = (k: string): Promise<string | undefined> =>
        one(
          `SELECT string_agg(concat_ws(' ', category, status, resolution_note), ', ' ORDER BY category) AS v FROM ops.discrepancy_ticket WHERE dedupe_key = '${k}'`,
        );
      const addBucket = (scopeKey: string): Promise<unknown> =>
        s.query(
          `INSERT INTO ops.alert_throttle_bucket (scope, scope_key, window_start) VALUES ('GLOBAL_NON_P0', '${scopeKey}', '2001-01-01')`,
        );
      const refused = async (action: () => Promise<unknown>): Promise<unknown> => {
        await s.query('SAVEPOINT refused');
        const error = await action().then(
          () => undefined,
          (e: unknown) => e,
        );
        await s.query('ROLLBACK TO SAVEPOINT refused');
        return error;
      };
      await s.query('BEGIN');
      try {
        await addBucket('ops');
        await addBucket('*');
        expect(
          await refused(() =>
            s.query(
              `CREATE UNIQUE INDEX older ON ops.discrepancy_ticket (dedupe_key) WHERE status IN ('OPEN','IN_PROGRESS') AND dedupe_key = '${key}'`,
            ),
          ),
        ).toMatchObject({ code: '23505' });

        await s.query(down);
        expect(await state(key)).toBe('IT_CORE OPEN, IT_OPS DISMISSED DOWN_0045_TWIN');
        expect(await state(alone)).toBe('IT_OPS OPEN');
        expect(
          await one(
            `SELECT string_agg(scope_key, ',') AS v FROM ops.alert_throttle_bucket WHERE window_start = '2001-01-01'`,
          ),
        ).toBe('*');
        expect(await refused(() => addBucket('ops'))).toMatchObject({ constraint: 'chk_throttle_scope_key' });

        await s.query(up);
        await addBucket('ops');
        expect(await state(key)).toBe('IT_CORE OPEN, IT_OPS DISMISSED DOWN_0045_TWIN');
      } finally {
        await s.query('ROLLBACK');
      }
    });
  });
});
