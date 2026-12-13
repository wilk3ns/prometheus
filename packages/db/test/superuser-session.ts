import pg from 'pg';
import { assertAdminSqlTarget, superuserUrl } from './admin-sql.js';

/**
 * Test-only: a set of INDEPENDENT superuser sessions on the integration database, for a test that must interleave two open transactions
 * (`adminSql` is one synchronous session per URL and cannot). The same fail-closed target guard as `adminSql` applies: a local host and a `*_it` database.
 */
export interface SuperuserSession {
  /** The server process id of this session (what `pg_stat_activity` and `pg_locks` name it by). */
  readonly pid: number;
  query<T extends Record<string, unknown> = Record<string, unknown>>(text: string): Promise<T[]>;
}

export async function withSuperuserSessions<T>(
  count: number,
  work: (sessions: readonly SuperuserSession[]) => Promise<T>,
): Promise<T> {
  const database = process.env['PG_DATABASE'] ?? '';
  const url = superuserUrl(database);
  const clients = Array.from(
    { length: count },
    () => new pg.Client({ connectionString: url, application_name: 'it-superuser-session' }),
  );
  try {
    const sessions: SuperuserSession[] = [];
    for (const client of clients) {
      await client.connect();
      const probe = await client.query<{ db: string; pid: number }>(
        'SELECT current_database() AS db, pg_backend_pid() AS pid',
      );
      assertAdminSqlTarget(new URL(url).hostname.replace(/^\[|\]$/g, ''), probe.rows[0]?.db ?? '');
      sessions.push({
        pid: probe.rows[0]?.pid ?? 0,
        query: async <R extends Record<string, unknown>>(text: string) => (await client.query<R>(text)).rows,
      });
    }
    return await work(sessions);
  } finally {
    await Promise.allSettled(clients.map((c) => c.end()));
  }
}
