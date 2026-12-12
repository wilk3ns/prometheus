import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads';
import { adminUrl } from '../../../scripts/env.mjs';

/**
 * Test-only superuser SQL over a DIRECT `pg` connection to the compose postgres (the worker thread in `admin-sql-worker.mjs` owns the
 * connection; this module keeps the synchronous `adminSql(statement): string` shape the integration tests were written against). It
 * replaced a `docker compose exec psql` per call (~2.5 s each; 41 curator ITs took ~20 min, a full `pnpm test:it` ~4.3 h): a call is now milliseconds.
 * It can rewrite WORM tables and functions, so it is FAIL-CLOSED (consult-5 c): it refuses to run when `NODE_ENV=production`, unless the
 * connection points at a local host, and unless the database the superuser session actually lands in is an integration database (`*_it`).
 * The credentials are the compose test env's (`PG_ADMIN_USER` / `PG_ADMIN_PASSWORD`, or one `IT_SUPERUSER_DATABASE_URL`); production code
 * never imports `@prometheus/db/testing` (dependency-cruiser `no-test-imports-in-src`).
 *
 * Output matches `psql -At`: fields joined by `|`, rows by a newline, NULL as the empty string, values as the server's own text; command
 * tags (`INSERT 0 1`) are not printed. Session state does not leak between calls (`DISCARD ALL`), as with a fresh psql per call.
 */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);
const IT_DATABASE = /_it$/;
const CALL_TIMEOUT_MS = 120_000;

/** Pure half of the guard: the configured host must be local and the database an `*_it` one. */
export function assertAdminSqlTarget(host: string | undefined, database: string): void {
  if (host === undefined || !LOCAL_HOSTS.has(host)) {
    throw new Error(
      `adminSql refuses host '${host ?? '<unset>'}': superuser test SQL runs against a local container only`,
    );
  }
  if (!IT_DATABASE.test(database)) {
    throw new Error(`adminSql refuses database '${database}': the name must end in _it`);
  }
}

/** The superuser connection URL for `database`: `IT_SUPERUSER_DATABASE_URL` (its database part replaced) or the compose test env's coordinates. */
export function superuserUrl(database: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env['NODE_ENV'] === 'production') {
    throw new Error('adminSql refuses to run with NODE_ENV=production');
  }
  const configured = env['IT_SUPERUSER_DATABASE_URL'];
  if (configured === undefined || configured === '') return adminUrl(database);
  const url = new URL(configured);
  url.pathname = `/${database}`;
  return url.toString();
}

/** A refused or failed statement. `stderr` carries the server's own `ERROR:` text (what the psql client printed), which tests read to tell one refusal from another. */
export class AdminSqlError extends Error {
  override readonly name = 'AdminSqlError';
  constructor(readonly stderr: string) {
    super(stderr);
  }
}

let bridge: { worker: Worker; flag: Int32Array; inbox: MessagePort } | undefined;

function openBridge() {
  if (bridge !== undefined) return bridge;
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./admin-sql-worker.mjs', import.meta.url), {
    workerData: { signal: flag, port: port2 },
    transferList: [port2],
  });
  worker.unref();
  port1.unref();
  bridge = { worker, flag, inbox: port1 };
  return bridge;
}

function call(url: string, statement: string): string {
  const { worker, flag, inbox } = openBridge();
  Atomics.store(flag, 0, 0);
  worker.postMessage({ url, statement });
  if (Atomics.wait(flag, 0, 0, CALL_TIMEOUT_MS) === 'timed-out') {
    throw new Error(`adminSql timed out after ${CALL_TIMEOUT_MS} ms`);
  }
  const message = receiveMessageOnPort(inbox)?.message as
    { ok: true; text: string } | { ok: false; message: string } | undefined;
  if (message === undefined) throw new Error('adminSql worker answered without a message');
  if (!message.ok) throw new AdminSqlError(message.message);
  return message.text.trim();
}

const verified = new Set<string>();

/** Superuser SQL against the integration database `database` (`*_it` only). */
export function adminSqlOn(database: string, statement: string): string {
  const url = superuserUrl(database);
  if (!verified.has(url)) {
    // the guard looks at where the superuser session really lands, not only at the environment
    assertAdminSqlTarget(
      new URL(url).hostname.replace(/^\[|\]$/g, ''),
      call(url, 'SELECT current_database()'),
    );
    verified.add(url);
  }
  return call(url, statement);
}

export function adminSql(statement: string): string {
  return adminSqlOn(process.env['PG_DATABASE'] ?? 'prometheus_it', statement);
}

/**
 * One transaction of superuser statements with triggers bypassed ONLY inside it (`SET LOCAL`): the cleanup of WORM rows
 * a test had to create. `COMMIT` is reached only if every statement succeeded (the whole call is one simple query).
 */
export function adminCleanupTx(statements: readonly string[]): string {
  return adminSql(
    ['BEGIN', 'SET LOCAL session_replication_role = replica', ...statements, 'COMMIT'].join('; '),
  );
}
