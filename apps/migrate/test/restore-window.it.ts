import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSession, type SqlSession } from '@prometheus/db';
import { createScratchDatabase, itConnection } from '@prometheus/db/testing';
import { adminUrl } from '../../../scripts/env.mjs';
import { confirmRestore, openRestoreWindow } from '../src/restore-window.js';

/** [ENG-T8 P17.3][505 N-1] what `restore-open` and `restore-confirm` of the migrate job do to `compliance.restore_window`, on a database of their own. */
describe('[ENG-T8 P17.3] the restore commands of the migrate job', () => {
  const past = new Date(Date.now() - 3_600_000);
  let client: SqlSession;
  let where: { host: string; port: number; database: string; sslmode: 'disable' };

  beforeAll(async () => {
    const url = new URL(adminUrl(createScratchDatabase('prometheus_migrate_window_it')));
    where = {
      host: url.hostname,
      port: Number(url.port),
      database: url.pathname.slice(1),
      sslmode: 'disable',
    };
    client = await openSession({
      ...where,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    });
  });
  afterAll(() => client.end());

  const windows = async (): Promise<number> =>
    (await client.query('SELECT 1 FROM compliance.restore_window')).rows.length;
  /** A session of a service of the application on `database`. */
  const service = (login: 'app_core' | 'wiki_writer', database = where.database): Promise<SqlSession> =>
    openSession({ ...where, database, user: login, password: itConnection(login).password ?? '' });

  it('CONTROL: with no restore under way there is nothing to confirm', async () => {
    await expect(confirmRestore(client)).rejects.toMatchObject({ code: 'RESTORE_NOTHING_TO_CONFIRM' });
  });

  it('CONTROL: a backup from the future is refused and no window is opened', async () => {
    const future = new Date(Date.now() + 3_600_000);
    await expect(openRestoreWindow(client, future)).rejects.toMatchObject({ code: 'COMMAND_INVALID' });
    expect(await windows()).toBe(0);
  });

  it('[P17.3-A] the role it speaks as sees who is connected without a privilege: the login is visible, the query is not', async () => {
    const other = await service('app_core');
    try {
      await client.query('SET ROLE migrator');
      const seen = await client.query(
        `SELECT usename::text AS login, query, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super,
                pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS reads_all
           FROM pg_stat_activity WHERE datname = current_database() AND usename = 'app_core'`,
      );
      expect(seen.rows).toEqual([
        { login: 'app_core', query: '<insufficient privilege>', super: false, reads_all: false },
      ]);
    } finally {
      await other.end();
    }
  });

  it.each(['app_core', 'wiki_writer'] as const)(
    '[P17.3-A] refuses to open under a running service (%s) and names it: it asks only when it starts',
    async (login) => {
      const running = await service(login);
      try {
        await expect(openRestoreWindow(client, past)).rejects.toMatchObject({
          code: 'RESTORE_SERVICES_RUNNING',
          message: expect.stringContaining(login) as string,
        });
        expect(await windows()).toBe(0);
      } finally {
        await running.end();
      }
    },
  );

  it('CONTROL: opens one window once no service is connected here (one on another database does not count); the same instant again changes nothing; another one is refused', async () => {
    const elsewhere = await service('app_core', itConnection('app_core').database);
    try {
      // the server drops the session of the row before a moment after its client has ended
      await expect
        .poll(
          () =>
            openRestoreWindow(client, past).catch((error: { code?: string }) => {
              if (error.code === 'RESTORE_SERVICES_RUNNING') return error.code;
              throw error;
            }),
          { timeout: 5_000 },
        )
        .toBe(true);
      expect(await openRestoreWindow(client, past)).toBe(false);
      await expect(openRestoreWindow(client, new Date(past.getTime() - 1000))).rejects.toMatchObject({
        code: 'RESTORE_ALREADY_OPEN',
      });
      expect(await windows()).toBe(1);
    } finally {
      await elsewhere.end();
    }
  });

  it('confirms only after the erasures were applied, and once', async () => {
    await expect(confirmRestore(client)).rejects.toMatchObject({ code: 'RESTORE_NOTHING_TO_CONFIRM' });
    await client.query('SELECT compliance.restore_window_replayed()');
    await confirmRestore(client);
    await expect(confirmRestore(client)).rejects.toMatchObject({ code: 'RESTORE_NOTHING_TO_CONFIRM' });
    expect(
      (await client.query('SELECT 1 FROM compliance.restore_window WHERE confirmed_at IS NOT NULL')).rows,
    ).toHaveLength(1);
  });
});
