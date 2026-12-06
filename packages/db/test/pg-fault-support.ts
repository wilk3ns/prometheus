import pg from 'pg';

/**
 * Test-only fault injection against the `pg` driver (this package owns the vendor import). Used by the core ITs that
 * prove behaviour under connection loss: an ambiguous COMMIT and `pg_terminate_backend` storms against DBOS.
 */

type QueryFn = (this: unknown, ...args: unknown[]) => unknown;

/**
 * After the next COMMIT that is sent while `isArmed()` returns true, the client socket is destroyed `afterMs` later:
 * the server has the COMMIT (it will commit), the client never reads the answer. One shot; returns the restore function
 * and a counter of injected drops.
 */
export function dropConnectionAfterNextCommit(
  isArmed: () => boolean,
  afterMs = 15,
): { restore: () => void; drops: () => number } {
  const proto = pg.Client.prototype as unknown as { query: QueryFn };
  const real = proto.query;
  let drops = 0;
  proto.query = function (this: unknown, ...args: unknown[]): unknown {
    const first: unknown = args[0];
    const text = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text;
    const result = real.apply(this, args);
    if (drops === 0 && isArmed() && typeof text === 'string' && /^commit$/i.test(text.trim())) {
      drops += 1;
      const client = this as { connection: { stream: { destroy(): void } } };
      setTimeout(() => client.connection.stream.destroy(), afterMs);
    }
    return result;
  };
  return {
    restore: () => {
      proto.query = real;
    },
    drops: () => drops,
  };
}

/** `pg_terminate_backend` on every backend of `role` (except the killer's own); returns how many were terminated. */
export async function terminateBackendsOf(
  adminUrl: string,
  role: string,
  rounds: number,
  gapMs: number,
): Promise<number> {
  const admin = new pg.Client({ connectionString: adminUrl });
  admin.on('error', () => undefined);
  await admin.connect();
  let killed = 0;
  for (let i = 0; i < rounds; i += 1) {
    const r = await admin.query<{ n: string }>(
      'SELECT count(*) FILTER (WHERE pg_terminate_backend(pid)) AS n FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()',
      [role],
    );
    killed += Number(r.rows[0]?.n ?? 0);
    await new Promise((resolve) => setTimeout(resolve, gapMs));
  }
  await admin.end();
  return killed;
}

/** Control (a): a pool nobody listens on; one idle backend is left in it. */
export async function bareIdlePool(url: string): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  await pool.query('SELECT 1');
  return pool;
}

/** Control (b): a pool handed to DBOS as `systemDatabasePool` without an error listener. */
export function unlistenedPool(url: string): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 4 });
}
