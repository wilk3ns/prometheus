import pg from 'pg';
import { sslOptionFor, type DbConnectionOptions } from './factory.js';

/**
 * A single session for tools that run plain SQL as a named login (the migrate one-shot: role provisioning, gates, the negative login test). It is NOT a pool and not a Kysely handle: the
 * application never uses it. It lives here because `pg` may be imported by this package only.
 */
export interface SqlSession {
  query<R extends object = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: R[] }>;
  end(): Promise<void>;
}

export interface SessionOptions {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly sslmode: DbConnectionOptions['sslmode'];
  readonly caPath?: string;
}

const clientConfig = (o: SessionOptions): pg.ClientConfig => ({
  host: o.host,
  port: o.port,
  database: o.database,
  user: o.user,
  password: o.password,
  ssl: sslOptionFor(o.sslmode, { ...(o.caPath === undefined ? {} : { caPath: o.caPath }), host: o.host }),
  connectionTimeoutMillis: 10_000,
  application_name: 'prometheus-session',
});

export async function openSession(options: SessionOptions): Promise<SqlSession> {
  const client = new pg.Client(clientConfig(options));
  await client.connect();
  return {
    async query<R extends object = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
      const result = await client.query<R & pg.QueryResultRow>(
        text,
        params === undefined ? undefined : [...params],
      );
      return { rows: result.rows };
    },
    end: () => client.end(),
  };
}

/** An authentication failure: wrong password (28P01) or no such role / not allowed (28000). */
export function isAuthFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === '28P01' || error.code === '28000')
  );
}

/** True when the login is accepted, false on an authentication failure; any other error (network, TLS) is thrown, so "could not connect" never counts as "the password is wrong". */
export async function loginAccepted(options: SessionOptions): Promise<boolean> {
  const client = new pg.Client(clientConfig(options));
  try {
    await client.connect();
    return true;
  } catch (error) {
    if (isAuthFailure(error)) return false;
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}
