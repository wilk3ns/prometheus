import pg from 'pg';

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
