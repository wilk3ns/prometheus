import pg from 'pg';
import { assertAdminSqlTarget, superuserUrl } from './admin-sql.js';

/**
 * Test-only: a plain `pg` session under a LOGIN role other than the pool roles (`migrator_local`, `ops_local`), to prove
 * what such a role can and cannot do (e.g. `SET ROLE migrator`). Owns its `pg` import beside `pg-fault-support.ts`.
 */
export interface RawSession {
  query<T extends Record<string, unknown>>(text: string): Promise<{ readonly rows: T[] }>;
}

export async function withRawLogin<T>(
  login: { readonly user: string; readonly password: string },
  work: (session: RawSession) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    host: process.env['PG_HOST'],
    port: Number(process.env['PG_PORT']),
    database: process.env['PG_DATABASE'],
    user: login.user,
    password: login.password,
  });
  // the server may end the session on purpose (a timeout test); the pending or next query then rejects, which is what the test asserts, so the idle-client 'error' event is not an unhandled one
  client.on('error', () => undefined);
  await client.connect();
  try {
    return await work({
      query: async <R extends Record<string, unknown>>(text: string) => {
        const r = await client.query<R>(text);
        return { rows: r.rows };
      },
    });
  } finally {
    await client.end();
  }
}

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
