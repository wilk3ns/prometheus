import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  adminSql,
  itConnection,
  withRawLogin,
  withSuperuserSessions,
  type SuperuserSession,
} from '@prometheus/db/testing';
import { rollbackNotice, runPreflight } from '../../../scripts/db-rollback-preflights.mjs';
import { assertT8RestoreWindow } from '../../../scripts/db-t8-restore-window.mjs';

/**
 * [ENG-T8 P17.3][ARCHITECT-P17-SPEC section 3, migration 0047][guardrail: GDPR Art. 17, an erased person does not come back with a backup] what the database holds for a restore: only the administrator
 * opens a window, and only while one is open may the core write an erasure with an instant of its own. Every row is rolled back: an open window left behind would stop every core.
 */
const V = '2026122600047';
const CORE = { user: 'app_core', password: itConnection('app_core').password ?? '' };
const ERASED = '2026-12-01 10:00:00.123456+00';
const OPEN = `INSERT INTO compliance.restore_window (backup_created_at) VALUES ('2026-12-01T00:00:00Z')`;
const CALLS = [
  `SELECT compliance.restore_seed_account('${randomUUID()}', '${ERASED}')`,
  `SELECT compliance.restore_redate_art9('${randomUUID()}', '${ERASED}')`,
  'SELECT compliance.restore_window_replayed()',
];

/** One superuser session in a transaction that is always rolled back. */
const inTx = (work: (s: SuperuserSession) => Promise<void>): Promise<void> =>
  withSuperuserSessions(1, async ([s]) => {
    if (s === undefined) throw new Error('no session');
    await s.query('BEGIN');
    try {
      await work(s);
    } finally {
      await s.query('ROLLBACK');
    }
  });

describe('[ENG-T8 P17.3] `pnpm db:verify` holds who may touch a restore window', () => {
  const after = (change: string) => (query: string) => adminSql(`BEGIN; ${change}; ${query}; ROLLBACK`);

  it('the facts of db:verify hold', () => {
    expect(() => assertT8RestoreWindow(adminSql)).not.toThrow();
    expect(() => assertT8RestoreWindow(after('SELECT 1 WHERE false'))).not.toThrow();
  });

  it.each([
    ['INSERT ON compliance.restore_window TO app_core', 'no role writes compliance.restore_window'],
    ['UPDATE (confirmed_at) ON compliance.restore_window TO app_core', 'no role writes'],
    ['DELETE ON compliance.restore_window TO ops_api', 'no role writes'],
    ['SELECT ON compliance.restore_window TO ops_api', 'only app_core reads'],
    [
      'EXECUTE ON FUNCTION compliance.restore_seed_account(uuid, timestamptz) TO ops_api',
      'restore_seed_account',
    ],
    ['EXECUTE ON FUNCTION compliance.read_erasure_ledger() TO wiki_writer', 'read_erasure_ledger'],
    ['EXECUTE ON FUNCTION compliance.restore_window_replayed() TO PUBLIC', 'restore_window_replayed'],
    [
      'EXECUTE ON FUNCTION compliance.assert_restore_window_open() TO app_core',
      'assert_restore_window_open is for those definers only',
    ],
    [
      'EXECUTE ON FUNCTION ops.restore_state() TO PUBLIC',
      'ops.restore_state() is a definer of the migrator with a pinned search_path, granted to app_core, ops_api and wiki_writer and to nobody else',
    ],
    ['EXECUTE ON FUNCTION ops.restore_state() TO ops_admin', 'and to nobody else'],
    // the readers of the marker and those who may ask are one set: a new reader needs the question too
    [
      'SELECT ON ops.deployment_marker TO ops_admin',
      'whoever reads ops.deployment_marker may ask ops.restore_state()',
    ],
  ])('CONTROL: GRANT %s fails it by name', (grant, fact) => {
    expect(() => assertT8RestoreWindow(after(`GRANT ${grant}`))).toThrow(fact);
  });

  it('CONTROL: a reader of the marker who may no longer ask fails it by name', () => {
    expect(() =>
      assertT8RestoreWindow(after('REVOKE EXECUTE ON FUNCTION ops.restore_state() FROM wiki_writer')),
    ).toThrow('ops.restore_state()');
  });

  it('the core itself opens, confirms and removes none', async () => {
    await withRawLogin(CORE, async (s) => {
      await expect(s.query('SELECT count(*) FROM compliance.restore_window')).resolves.toBeDefined();
      for (const statement of [
        OPEN,
        'UPDATE compliance.restore_window SET confirmed_at = now()',
        'DELETE FROM compliance.restore_window',
      ])
        await expect(s.query(statement), statement).rejects.toMatchObject({ code: '42501' });
    });
  });
});

describe('[ENG-T8 P17.3] the functions that act on a window', () => {
  it('with no window open the core is refused each of them: RESTORE_WINDOW_CLOSED', async () => {
    await withRawLogin(CORE, async (s) => {
      for (const call of CALLS) await expect(s.query(call), call).rejects.toThrow('RESTORE_WINDOW_CLOSED');
    });
  });

  it('CONTROL: with one open they answer; the instants are kept to the microsecond, and once it is replayed they are refused again', () =>
    inTx(async (s) => {
      const [account, document] = [randomUUID(), randomUUID()];
      const at = async (id: string): Promise<string | undefined> =>
        (
          await s.query<{ v: string }>(
            `SELECT to_char(erased_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS v FROM compliance.read_erasure_ledger() WHERE subject_id = '${id}'`,
          )
        )[0]?.v;
      await s.query(OPEN);
      await s.query(
        `INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ART9_DOCUMENT', '${document}')`,
      );
      await s.query('SET LOCAL SESSION AUTHORIZATION app_core');
      await s.query(`SELECT compliance.restore_seed_account('${account}', '${ERASED}')`);
      // the ledger keeps what it has: a second instant changes nothing
      await s.query(`SELECT compliance.restore_seed_account('${account}', '2026-12-02 00:00:00+00')`);
      await s.query(`SELECT compliance.restore_redate_art9('${document}', '${ERASED}')`);
      expect([await at(account), await at(document)]).toEqual([
        '2026-12-01 10:00:00.123456',
        '2026-12-01 10:00:00.123456',
      ]);
      await s.query('SELECT compliance.restore_window_replayed()');
      await expect(s.query(CALLS[0] ?? '')).rejects.toThrow('RESTORE_WINDOW_CLOSED');
    }));

  it('the ledger is append-only again as soon as a row was re-dated', () =>
    inTx(async (s) => {
      const document = randomUUID();
      await s.query(OPEN);
      await s.query(`SELECT compliance.restore_redate_art9('${document}', '${ERASED}')`);
      await expect(
        s.query(`DELETE FROM compliance.erasure_ledger WHERE subject_id = '${document}'`),
      ).rejects.toThrow('ERASURE_LEDGER_APPEND_ONLY');
    }));

  it.each(['restore_seed_account', 'restore_redate_art9'])('%s refuses an instant in the future', (fn) =>
    inTx(async (s) => {
      await s.query(OPEN);
      await expect(
        s.query(`SELECT compliance.${fn}('${randomUUID()}', now() + interval '1 minute')`),
      ).rejects.toThrow('RESTORE_ERASED_AT_INVALID');
    }),
  );

  it('one window at a time; a new one may open once the last was replayed', () =>
    inTx(async (s) => {
      await s.query(OPEN);
      await s.query('SAVEPOINT one');
      await expect(
        s.query(
          `INSERT INTO compliance.restore_window (opened_at, backup_created_at) VALUES (now() + interval '1 second', now())`,
        ),
      ).rejects.toMatchObject({ code: '23505' });
      await s.query('ROLLBACK TO SAVEPOINT one');
      await s.query('SELECT compliance.restore_window_replayed()');
      await expect(
        s.query(
          `INSERT INTO compliance.restore_window (opened_at, backup_created_at) VALUES (now() + interval '1 second', now())`,
        ),
      ).resolves.toBeDefined();
    }));

  it('a window is not confirmed before its erasures were applied', () =>
    inTx(async (s) => {
      await s.query(OPEN);
      await expect(
        s.query('UPDATE compliance.restore_window SET confirmed_at = now()'),
      ).rejects.toMatchObject({ code: '23514' });
    }));
});

describe('[ENG-T8 P17.3-A] ops.restore_state(), what a process asks before it serves', () => {
  it('names each state of a restore, to each role that reads the deployment marker; the last one that is not over decides', () =>
    inTx(async (s) => {
      const asked = async (): Promise<string[]> => {
        const answers: string[] = [];
        for (const role of ['app_core', 'ops_api', 'wiki_writer']) {
          await s.query(`SET LOCAL ROLE ${role}`);
          answers.push((await s.query<{ v: string }>('SELECT ops.restore_state() AS v'))[0]?.v ?? '');
          await s.query('RESET ROLE');
        }
        return answers;
      };
      const all = (state: string): string[] => [state, state, state];
      expect(await asked()).toEqual(all('NONE'));
      await s.query(OPEN);
      expect(await asked()).toEqual(all('REPLAY_PENDING'));
      await s.query('SELECT compliance.restore_window_replayed()');
      expect(await asked()).toEqual(all('AWAITING_CONFIRMATION'));
      // a second restore over one that nobody confirmed
      await s.query(
        `INSERT INTO compliance.restore_window (opened_at, backup_created_at) VALUES (now() + interval '1 second', now())`,
      );
      expect(await asked()).toEqual(all('REPLAY_PENDING'));
      await s.query(
        'UPDATE compliance.restore_window SET replayed_at = coalesce(replayed_at, now()), confirmed_at = now()',
      );
      expect(await asked()).toEqual(all('NONE'));
    }));

  it('CONTROL: a role that does not read the marker is refused', () =>
    inTx(async (s) => {
      await s.query('SET LOCAL ROLE telemetry_writer');
      await expect(s.query('SELECT ops.restore_state()')).rejects.toMatchObject({ code: '42501' });
    }));
});

describe('[ENG-T8 P17.3] a rollback of 0047', () => {
  const read = (file: string): string =>
    readFileSync(new URL(`../../../db/migrations/${file}`, import.meta.url), 'utf8');
  const [up = '', down = ''] = read(`${V}_t8_restore_window.sql`).split('-- migrate:down');
  const FINISH = ', replayed_at, confirmed_at';
  const row = (state: 'open' | 'replayed' | 'confirmed'): string =>
    state === 'open'
      ? OPEN
      : `INSERT INTO compliance.restore_window (backup_created_at${state === 'confirmed' ? FINISH : ', replayed_at'}) VALUES ('2026-12-01T00:00:00Z', now()${state === 'confirmed' ? ', now()' : ''})`;

  it.each(['open', 'replayed'] as const)(
    'is refused while a restore is %s, by the preflight and by the down itself',
    (state) =>
      inTx(async (s) => {
        await s.query(row(state));
        const count = (
          await s.query<{ n: string }>(
            'SELECT count(*)::text AS n FROM compliance.restore_window WHERE replayed_at IS NULL OR confirmed_at IS NULL',
          )
        )[0]?.n;
        expect(runPreflight(() => count ?? '', '', V)).toEqual({
          code: 'ROLLBACK_PREFLIGHT_0047_RESTORE_IN_PROGRESS',
          detail: 'UNFINISHED_RESTORES=1',
        });
        await expect(s.query(down)).rejects.toThrow('DOWN_0047_RESTORE_IN_PROGRESS');
      }),
  );

  it('CONTROL: a finished restore does not stop it; down, then up again, and in between the function of 0041 is back byte for byte', () =>
    inTx(async (s) => {
      expect(runPreflight((_db, sql) => adminSql(sql), '', V)).toBeUndefined();
      expect(rollbackNotice(() => '0', '', V)).toMatch(/^0047 down puts back/);
      await s.query(row('confirmed'));
      const dropped = ['ops.terminate_ops', 'l0_holder'].join('_');
      const facts = async (): Promise<string | undefined> =>
        (
          await s.query<{ v: string }>(
            `SELECT concat_ws(' ', to_regclass('compliance.restore_window') IS NOT NULL, to_regprocedure('compliance.read_erasure_ledger()') IS NOT NULL, to_regprocedure('ops.restore_state()') IS NOT NULL, to_regprocedure('${dropped}(integer)') IS NOT NULL) AS v`,
          )
        )[0]?.v;
      await s.query(down);
      expect(await facts()).toBe('f f f t');
      const body = (
        await s.query<{ src: string }>(
          `SELECT prosrc AS src FROM pg_proc WHERE oid = to_regprocedure('${dropped}(integer)')`,
        )
      )[0]?.src;
      const of0041 = read('2026122400041_t8_step_up_verification.sql').replaceAll('\r\n', '\n');
      expect(body?.length).toBeGreaterThan(100);
      expect(of0041).toContain(body?.replaceAll('\r\n', '\n'));
      await s.query(up);
      expect(await facts()).toBe('t t t f');
    }));
});
