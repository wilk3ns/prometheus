// Worker half of `admin-sql.ts`: owns the direct `pg` superuser connections of one test process and answers one statement at a time.
// The main thread blocks on a shared flag while this worker runs the statement, so the caller keeps the synchronous `adminSql` shape
// without paying a `docker compose exec` per call. Plain ESM on purpose: a worker thread cannot load the TypeScript sources.
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';

const { Client } = createRequire(import.meta.url)('pg');
const { signal, port } = workerData;

// psql prints every value as the server's own text; keeping `pg` from parsing types preserves that output ('t'/'f', '\x..' bytea, '{a,b}' arrays)
const rawTypes = { getTypeParser: () => (value) => value };

/** @type {Map<string, {client: import('pg').Client, dead: boolean}>} */
const sessions = new Map();

async function session(url) {
  const known = sessions.get(url);
  if (known !== undefined && !known.dead) return known;
  const client = new Client({ connectionString: url, types: rawTypes, application_name: 'it-admin-sql' });
  const fresh = { client, dead: false };
  client.on('error', () => {
    fresh.dead = true;
  });
  client.on('end', () => {
    fresh.dead = true;
  });
  await client.connect();
  sessions.set(url, fresh);
  return fresh;
}

/** psql `-At` rendering: fields joined by `|`, rows by a newline, NULL as the empty string; command tags are not printed. */
function render(result) {
  const results = Array.isArray(result) ? result : [result];
  return results
    .filter((r) => r.fields.length > 0)
    .flatMap((r) => r.rows.map((row) => row.map((value) => value ?? '').join('|')))
    .join('\n');
}

function describe(error) {
  if (!(error instanceof Error)) return String(error);
  const { detail, hint, constraint } = error;
  return [
    `ERROR:  ${error.message}`,
    detail && `DETAIL:  ${detail}`,
    hint && `HINT:  ${hint}`,
    constraint && `CONSTRAINT:  ${constraint}`,
  ]
    .filter(Boolean)
    .join('\n');
}

parentPort.on('message', async ({ url, statement }) => {
  let reply;
  try {
    const s = await session(url);
    try {
      reply = { ok: true, text: render(await s.client.query({ text: statement, rowMode: 'array' })) };
    } catch (error) {
      // an aborted explicit transaction would poison the next call; a lost connection is replaced on the next one
      await s.client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      // a statement may have set session state (SET ROLE, SET session_replication_role): the next call starts clean, as a fresh psql would
      if (!s.dead) await s.client.query('DISCARD ALL').catch(() => undefined);
    }
  } catch (error) {
    reply = { ok: false, message: describe(error) };
  }
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
