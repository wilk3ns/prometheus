import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection, withSuperuserSessions } from '@prometheus/db/testing';
import { createUuidV7Generator, sha256Hex, systemClock } from '@prometheus/kernel';
import { KyselyTicketStore } from '../src/modules/admin/index.js';
import {
  CuratorRejectionWatch,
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
/** The newest ticket of a key, as text. */
const ticket = (key: string): string =>
  adminSql(
    `SELECT concat_ws(' ', priority, category, status, coalesce(assignee_admin_id::text, '-'), tg_digest_roll_count, CASE WHEN raised_by_ops THEN 'ops' ELSE 'core' END, summary_struct->>'by')
       FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
const idOf = (key: string): string =>
  adminSql(
    `SELECT id FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
const owed = async (key: string): Promise<boolean> => {
  const id = idOf(key);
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
      markAlerted: (ids) => alerts.markAlerted(ids),
    },
    sink: { send: () => Promise.resolve() },
    claim: () => Promise.resolve(true),
    release: () => Promise.resolve(),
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

describe('[ENG-T8][0045-4][0045-5][0045-6][0045-7] a dedupe key the ops-api holds', () => {
  it('test 4: the P0 of the core takes over the P2 the ops-api raised under its key: one open ticket, the core’s, owed; CONTROL: before 0045 it stays a P2 that nobody is told about', async () => {
    const key = keyFor('ops-l0-hogged');
    await run(it$.db, raiseSql(key, 'P2', 'IT_OPS', true));
    const id = idOf(key);
    await sink.raise({
      priority: 'P0',
      category: 'OPS_L0_HOGGED',
      dedupeKey: key as IncidentKey,
      summary: { heldSamples: 9, windowSamples: 10 },
    });
    expect(ticket(key)).toBe('P0 OPS_L0_HOGGED OPEN - 1 core');
    expect(idOf(key)).toBe(id);
    expect(
      adminSql(
        `SELECT summary_struct->>'heldSamples', auto_resolvable FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}'`,
      ),
    ).toBe('9|f');
    expect(await owed(key)).toBe(true);

    const squat = keyFor('ops-l0-hogged');
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      const setup = [
        functionBefore(V, 'ops.raise_ticket'),
        by('ops_api_server', raiseSql(squat, 'P2', 'IT_OPS')),
        by('app_core', raiseSql(squat, 'P0', 'OPS_L0_HOGGED')),
      ].join('; ');
      const after = (what: string): string =>
        `SELECT ${what} AS v FROM ops.discrepancy_ticket WHERE dedupe_key = '${squat}'`;
      expect(await as(s, 'app_core', after(`priority || ' ' || category`), { setup })).toBe('P2 IT_OPS');
      expect(await as(s, 'app_core', after(`count(*) FILTER (WHERE ${OWED_BEFORE})::text`), { setup })).toBe(
        '0',
      );
    });
  });

  it('test 5: a squatted ticket the ops-api also claimed is OPEN and nobody’s after the raise of the core', async () => {
    const key = keyFor('claimed-squat');
    await run(it$.db, raiseSql(key, 'P1', 'IT_OPS'));
    await run(it$.db, claimSql(key));
    expect(ticket(key)).toBe(`P1 IT_OPS IN_PROGRESS ${adminId} 1 ops IT_OPS`);
    await run(core, raiseSql(key, 'P1', 'IT_CORE'));
    expect(ticket(key)).toBe('P1 IT_CORE OPEN - 1 core IT_CORE');
    expect(await owed(key)).toBe(true);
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

  it('test 7: a raise of the ops-api on a ticket of the core only counts: its priority, category and summary stay', async () => {
    const key = keyFor('rolled');
    await run(core, raiseSql(key, 'P0', 'IT_CORE'));
    await run(it$.db, raiseSql(key, 'P2', 'IT_OPS'));
    expect(ticket(key)).toBe('P0 IT_CORE OPEN - 2 core IT_CORE');
    expect(await owed(key)).toBe(true);
    // two raises of one side only count as well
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

  it('test 16: a ticket the ops-api raised under the key, open or closed, does not stop the page about it: one ticket of the core, OPEN and owed; CONTROL: a ticket of the core does, and the query of before 0045 finds neither', async () => {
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
    expect(count(open.key)).toBe('1 1');
    expect(count(closed.key)).toBe('2 1');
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
