import type { SqlSession } from '@prometheus/db';
import { describe, expect, it } from 'vitest';
import { MigrateRefusal } from '../src/errors.js';
import {
  assertMayEnterRehearsal,
  setRehearsalMarker,
  SMOKE_PROJECT,
  STUDENT_DATA_TABLES,
} from '../src/marker.js';
import {
  assertRoleSettings,
  assertSealed,
  DEV_LOGINS,
  DEV_PASSWORDS,
  proveDevPasswordsFail,
  MIGRATION_LOGIN_ROLES,
  preMigrationStatements,
  provisioningStatements,
  type LoginPasswords,
} from '../src/roles.js';

/** [P5b item 1][N-4][M-4][H-2] the migrate one-shot's decisions, without a database: the marker rule, the provisioning plan, the gates and the negative login test. */
const GOOD: LoginPasswords = {
  app_core: 'A'.repeat(32),
  dbos_sys: 'B'.repeat(32),
  wiki_writer: 'C'.repeat(32),
  tel_ingest_login: 'D'.repeat(32),
  ops_api_server: 'E'.repeat(32),
};

const refusal = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof MigrateRefusal ? error.code : 'OTHER';
  }
};

describe('[N-4] REHEARSAL_ON_LIVE_DATA', () => {
  it.each([
    [false, true, undefined, 'REHEARSAL_ON_LIVE_DATA'],
    [false, false, undefined, undefined],
    [true, true, undefined, undefined],
    [true, false, undefined, undefined],
    [false, true, SMOKE_PROJECT, undefined],
    [false, true, 'prometheus-selfhost', 'REHEARSAL_ON_LIVE_DATA'],
  ] as const)('marker %s, paid order %s, project %s -> %s', (markerSet, hasPaidOrder, project, code) => {
    expect(
      refusal(() => assertMayEnterRehearsal({ markerSet, hasPaidOrder, populatedTables: [], project })),
    ).toBe(code);
  });
});

describe('[R1 M-7][N-4 widened] REHEARSAL_ON_LIVE_DATA also for vault, identity and consent rows', () => {
  it('names every table of student data that the rule watches (a fixed list: identity, consent and the vault)', () => {
    expect(STUDENT_DATA_TABLES).toContain('identity.applicant');
    expect(STUDENT_DATA_TABLES).toContain('identity.consent_record');
    expect(STUDENT_DATA_TABLES).toContain('vault.document');
    expect(STUDENT_DATA_TABLES.every((t) => /^(identity|vault)\.[a-z_]+$/.test(t))).toBe(true);
  });

  it.each(STUDENT_DATA_TABLES)(
    'a row in %s with no marker refuses, and the message names the table',
    (table) => {
      let message = '';
      try {
        assertMayEnterRehearsal({
          markerSet: false,
          hasPaidOrder: false,
          populatedTables: [table],
          project: undefined,
        });
      } catch (error) {
        message = error instanceof MigrateRefusal ? `${error.code} ${error.message}` : 'OTHER';
      }
      expect(message).toMatch(/^REHEARSAL_ON_LIVE_DATA /);
      expect(message).toContain(table);
    },
  );

  it('CONTROL: no row anywhere passes; the marker already true passes; the smoke project passes', () => {
    const none = { hasPaidOrder: false, populatedTables: [] as string[] };
    expect(
      refusal(() => assertMayEnterRehearsal({ ...none, markerSet: false, project: undefined })),
    ).toBeUndefined();
    const some = { hasPaidOrder: true, populatedTables: ['identity.applicant'] };
    expect(
      refusal(() => assertMayEnterRehearsal({ ...some, markerSet: true, project: undefined })),
    ).toBeUndefined();
    expect(
      refusal(() => assertMayEnterRehearsal({ ...some, markerSet: false, project: SMOKE_PROJECT })),
    ).toBeUndefined();
  });
});

describe('[R1 M-7][N-4 widened] setRehearsalMarker reads every watched table before it writes', () => {
  /** A session that answers the marker (false), no paid order, and `populated` for the tables named in `full`; it records every statement. */
  const session = (full: readonly string[]): { client: SqlSession; sql: string[] } => {
    const sql: string[] = [];
    const client: SqlSession = {
      query: (text: string) => {
        sql.push(text);
        if (text.includes('deployment_marker WHERE'))
          return Promise.resolve({ rows: [{ rehearsal_ever: false }] as never[] });
        if (text.includes('paid_at')) return Promise.resolve({ rows: [{ paid: false }] as never[] });
        const populated = full.some((table) => text.includes(`FROM ${table})`));
        return Promise.resolve({ rows: [{ populated }] as never[] });
      },
      end: () => Promise.resolve(),
    };
    return { client, sql };
  };

  it.each(STUDENT_DATA_TABLES)('a row in %s refuses and nothing is updated', async (table) => {
    const { client, sql } = session([table]);
    await expect(setRehearsalMarker(client, undefined)).rejects.toMatchObject({
      code: 'REHEARSAL_ON_LIVE_DATA',
      message: expect.stringContaining(table),
    });
    expect(sql.some((text) => text.startsWith('UPDATE'))).toBe(false);
  });

  it('CONTROL: with every table empty the marker is set, after one read of each watched table', async () => {
    const { client, sql } = session([]);
    await setRehearsalMarker(client, undefined);
    expect(sql.filter((text) => text.includes('EXISTS (SELECT 1 FROM')).length).toBe(
      STUDENT_DATA_TABLES.length + 1,
    );
    expect(sql.some((text) => text.startsWith('UPDATE ops.deployment_marker'))).toBe(true);
  });
});

describe('[R1 M-7] the migration logins are created with their real password before any migration runs', () => {
  it('creates app_core, wiki_writer and dbos_sys (the roles migrations 0001 and 0007 create) with LOGIN and the given password, and never a development one', () => {
    const statements = preMigrationStatements(GOOD);
    expect(MIGRATION_LOGIN_ROLES).toEqual(['app_core', 'wiki_writer', 'dbos_sys']);
    expect(statements).toHaveLength(3);
    for (const role of MIGRATION_LOGIN_ROLES) {
      const statement = statements.find((x) => x.includes(`CREATE ROLE ${role} LOGIN PASSWORD`));
      expect(statement, role).toBeDefined();
      expect(statement).toContain(`ALTER ROLE ${role} PASSWORD`);
      expect(statement).not.toContain(DEV_PASSWORDS[role] ?? 'unreachable');
    }
  });

  it('refuses a development password or a malformed one before any statement is built', () => {
    expect(() => preMigrationStatements({ ...GOOD, app_core: DEV_PASSWORDS['app_core'] ?? '' })).toThrow(
      /SECRET_FORMAT|dev placeholder|24 to 128/,
    );
  });
});

describe('[ADR-S-T8-07] the provisioning plan', () => {
  const plan = provisioningStatements(GOOD);

  it('sets every password from the given values, drops every development login, and sets the three ops-api bounds', () => {
    for (const [role, password] of Object.entries(GOOD))
      expect(plan).toContain(`ALTER ROLE ${role} PASSWORD '${password}'`);
    for (const role of DEV_LOGINS) expect(plan).toContain(`DROP ROLE IF EXISTS ${role}`);
    for (const setting of [
      "statement_timeout = '10s'",
      "lock_timeout = '5s'",
      "idle_in_transaction_session_timeout = '5s'",
    ])
      expect(plan).toContain(`ALTER ROLE ops_api_server SET ${setting}`);
  });

  it('the ops-api login never keeps app_core or ops_admin, and holds ops_api by INHERIT only', () => {
    const at = (s: string): number => plan.indexOf(s);
    expect(at('REVOKE app_core FROM ops_api_server')).toBeGreaterThan(-1);
    expect(at('REVOKE ops_admin FROM ops_api_server')).toBeGreaterThan(-1);
    expect(at('GRANT ops_api TO ops_api_server WITH INHERIT TRUE, SET FALSE')).toBeGreaterThan(
      at('REVOKE ops_api FROM ops_api_server'),
    );
  });

  it.each([
    ['too short', 'short'],
    ['a quote', `${'x'.repeat(30)}'; DROP ROLE app_core; --`],
    ['a dev placeholder', `dev_${'x'.repeat(28)}`],
    ['a space', `${'x'.repeat(30)} y`],
  ])('refuses a password with %s before any statement is built', (_label, bad) => {
    expect(refusal(() => provisioningStatements({ ...GOOD, app_core: bad }))).toBe('SECRET_FORMAT');
  });
});

const fakeClient = (rows: unknown[]): SqlSession =>
  ({ query: () => Promise.resolve({ rows }) }) as unknown as SqlSession;

describe('[M-4] rolconfig is a deploy gate', () => {
  const full = ['statement_timeout=10s', 'lock_timeout=5s', 'idle_in_transaction_session_timeout=5s'];

  it('passes with all three, refuses with one missing, a different value, or no row', async () => {
    await expect(assertRoleSettings(fakeClient([{ rolconfig: full }]))).resolves.toBeUndefined();
    for (const rolconfig of [full.slice(1), ['statement_timeout=60s', ...full.slice(1)], null])
      await expect(assertRoleSettings(fakeClient([{ rolconfig }]))).rejects.toMatchObject({
        code: 'ROLE_SETTINGS_MISSING',
      });
    await expect(assertRoleSettings(fakeClient([]))).rejects.toMatchObject({ code: 'ROLE_SETTINGS_MISSING' });
  });
});

describe('[ADR-S-T8-07] the sealed ops_admin and the absence of development logins', () => {
  const client = (members: unknown[], dev: unknown[]): SqlSession => {
    let call = 0;
    return { query: () => Promise.resolve({ rows: call++ === 0 ? members : dev }) } as unknown as SqlSession;
  };

  it('passes for superusers and migrator only; refuses a stray member and a surviving development login', async () => {
    const ok = [
      { name: 'postgres', superuser: true },
      { name: 'migrator', superuser: false },
    ];
    await expect(assertSealed(client(ok, []))).resolves.toBeUndefined();
    await expect(assertSealed(client([...ok, { name: 'ops_local', superuser: false }], []))).rejects.toThrow(
      /ops_admin must have no member/,
    );
    await expect(assertSealed(client(ok, [{ rolname: 'ops_local' }]))).rejects.toMatchObject({
      code: 'DEV_LOGIN_PRESENT',
    });
  });
});

describe('[ADR-S-T8-07] the negative login test', () => {
  const login = (accepts: (user: string, password: string) => boolean) => (u: string, p: string) =>
    Promise.resolve(accepts(u, p));

  it('passes when only the provisioned passwords log in', async () => {
    await expect(
      proveDevPasswordsFail(
        login((u, p) => p === GOOD[u as keyof LoginPasswords]),
        GOOD,
      ),
    ).resolves.toBeUndefined();
  });

  it('CONTROL: a development password that still logs in is DEV_PASSWORD_STILL_VALID', async () => {
    await expect(
      proveDevPasswordsFail(
        login((u, p) => p === GOOD[u as keyof LoginPasswords] || p === DEV_PASSWORDS['app_core']),
        GOOD,
      ),
    ).rejects.toMatchObject({ code: 'DEV_PASSWORD_STILL_VALID' });
  });

  it('CONTROL: a provisioned password that does not log in is PASSWORD_NOT_APPLIED (a failing dev login would prove nothing)', async () => {
    await expect(
      proveDevPasswordsFail(
        login(() => false),
        GOOD,
      ),
    ).rejects.toMatchObject({ code: 'PASSWORD_NOT_APPLIED' });
  });
});
