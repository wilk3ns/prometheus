import type { SqlSession } from '@prometheus/db';
import { MigrateRefusal } from './errors.js';
import { LOGIN_SECRETS } from './roles.js';

/**
 * T8 P17.3: the two words only the database administrator may say about a restore (`compliance.restore_window`, migration 0047). On Azure this job says them; on the self-hosted target `selfhost:restore`
 * does, through the socket of the database. Between them the core's job `restore-replay` applies the exported erasures; no service starts before that, and a live core not until both are said.
 */
export type MigrateCommand =
  | { readonly kind: 'migrate' }
  | { readonly kind: 'restore-open'; readonly backupCreatedAt: Date }
  | { readonly kind: 'restore-confirm' };

/** An instant with its offset: without one, the zone of the container would decide which exports count as newer than the backup. */
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-]\d\d:\d\d)$/;

/** No argument: the migrations. Anything that is not exactly one of the commands is refused before a secret is read. */
export function parseCommand(argv: readonly string[]): MigrateCommand {
  const [name, instant, ...rest] = argv;
  if (name === undefined) return { kind: 'migrate' };
  if (name === 'restore-confirm' && instant === undefined) return { kind: 'restore-confirm' };
  if (name === 'restore-open' && instant !== undefined && rest.length === 0) {
    const backupCreatedAt = new Date(instant);
    if (INSTANT.test(instant) && !Number.isNaN(backupCreatedAt.getTime()))
      return { kind: 'restore-open', backupCreatedAt };
  }
  throw new MigrateRefusal(
    'COMMAND_INVALID',
    'expected no argument, `restore-open <instant of the backup, e.g. 2027-01-27T03:00:00Z>` or `restore-confirm`',
  );
}

/** The table belongs to `migrator`; the administrator of Azure's server is no superuser, so it speaks as the owner. */
const asOwner = (client: SqlSession): Promise<unknown> => client.query('SET ROLE migrator');

/**
 * A service asks about a restore only when it starts, so a window opened under one that runs would not stop it. `usename` is visible to every role in the rows of other sessions (their queries are not),
 * so this needs no privilege.
 */
async function assertServicesStopped(client: SqlSession): Promise<void> {
  const running = await client.query<{ login: string }>(
    'SELECT DISTINCT usename::text AS login FROM pg_stat_activity WHERE datname = current_database() AND usename = ANY($1) ORDER BY 1',
    [Object.keys(LOGIN_SECRETS)],
  );
  if (running.rows.length > 0)
    throw new MigrateRefusal(
      'RESTORE_SERVICES_RUNNING',
      `stop every service first; this database has sessions of ${running.rows.map((row) => row.login).join(', ')}`,
    );
}

/**
 * Says that the database was restored from a backup of `backupCreatedAt`. The same instant again changes nothing; another one while a restore is under way is refused, and so is any while a service of
 * the application is connected. `true` when a window was opened.
 */
export async function openRestoreWindow(client: SqlSession, backupCreatedAt: Date): Promise<boolean> {
  await asOwner(client);
  await assertServicesStopped(client);
  const instant = backupCreatedAt.toISOString();
  const unconfirmed = await client.query<{ same: boolean; open: boolean }>(
    'SELECT backup_created_at = $1::timestamptz AS same, replayed_at IS NULL AS open FROM compliance.restore_window WHERE confirmed_at IS NULL',
    [instant],
  );
  if (unconfirmed.rows.some((row) => row.same)) return false;
  if (unconfirmed.rows.some((row) => row.open))
    throw new MigrateRefusal('RESTORE_ALREADY_OPEN', 'a restore of another backup is under way');
  if (backupCreatedAt.getTime() > Date.now())
    throw new MigrateRefusal('COMMAND_INVALID', 'the instant of the backup is in the future');
  await client.query('INSERT INTO compliance.restore_window (backup_created_at) VALUES ($1::timestamptz)', [
    instant,
  ]);
  return true;
}

/** The last word on a restore, after its erasures were applied. */
export async function confirmRestore(client: SqlSession): Promise<void> {
  await asOwner(client);
  const confirmed = await client.query(
    'UPDATE compliance.restore_window SET confirmed_at = now() WHERE replayed_at IS NOT NULL AND confirmed_at IS NULL RETURNING backup_created_at',
  );
  if (confirmed.rows.length === 0)
    throw new MigrateRefusal(
      'RESTORE_NOTHING_TO_CONFIRM',
      'no restore waits for a confirmation: none was opened, or its erasures are not applied yet',
    );
}
