import type { SessionOptions } from '@prometheus/db';

export interface PgTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  /** The stack CA; the connection is verify-full against it. */
  readonly caPath: string;
}

/** The session options of one login against the stack's Postgres: TLS verified against the stack CA and the server name checked (never `require`, never `disable`). */
export function sessionOptions(target: PgTarget, user: string, password: string): SessionOptions {
  return { ...target, user, password, sslmode: 'verify-full' };
}
