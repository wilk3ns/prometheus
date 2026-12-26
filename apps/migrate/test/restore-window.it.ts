import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSession, type SqlSession } from '@prometheus/db';
import { createScratchDatabase } from '@prometheus/db/testing';
import { adminUrl } from '../../../scripts/env.mjs';
import { confirmRestore, openRestoreWindow } from '../src/restore-window.js';

/** [ENG-T8 P17.3][505 N-1] what `restore-open` and `restore-confirm` of the migrate job do to `compliance.restore_window`, on a database of their own. */
describe('[ENG-T8 P17.3] the restore commands of the migrate job', () => {
  const past = new Date(Date.now() - 3_600_000);
  let client: SqlSession;

  beforeAll(async () => {
    const url = new URL(adminUrl(createScratchDatabase('prometheus_migrate_window_it')));
    client = await openSession({
      host: url.hostname,
      port: Number(url.port),
      database: url.pathname.slice(1),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      sslmode: 'disable',
    });
  });
  afterAll(() => client.end());

  const windows = async (): Promise<number> =>
    (await client.query('SELECT 1 FROM compliance.restore_window')).rows.length;

  it('CONTROL: with no restore under way there is nothing to confirm', async () => {
    await expect(confirmRestore(client)).rejects.toMatchObject({ code: 'RESTORE_NOTHING_TO_CONFIRM' });
  });

  it('CONTROL: a backup from the future is refused and no window is opened', async () => {
    const future = new Date(Date.now() + 3_600_000);
    await expect(openRestoreWindow(client, future)).rejects.toMatchObject({ code: 'COMMAND_INVALID' });
    expect(await windows()).toBe(0);
  });

  it('opens one window; the same instant again changes nothing; another one is refused', async () => {
    expect(await openRestoreWindow(client, past)).toBe(true);
    expect(await openRestoreWindow(client, past)).toBe(false);
    await expect(openRestoreWindow(client, new Date(past.getTime() - 1000))).rejects.toMatchObject({
      code: 'RESTORE_ALREADY_OPEN',
    });
    expect(await windows()).toBe(1);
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
