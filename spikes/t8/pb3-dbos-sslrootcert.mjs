/**
 * T8 P1a probe PB-3 (SPIKE CODE, never imported by production): DBOS launches against a TLS-only Postgres with
 * `?sslmode=verify-full&sslrootcert=<file>` (the form ADR-S-T8-05 relies on), and a wrong CA is refused.
 *
 * usage: node pb3-dbos-sslrootcert.mjs <good-ca.pem> <wrong-ca.pem> <host> <port> <password>
 * The DBOS SDK is resolved from apps/core (the only workspace that declares it); nothing here is imported by src/.
 */
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const [goodCa, wrongCa, host, port, password] = process.argv.slice(2);
if (![goodCa, wrongCa, host, port, password].every(Boolean)) throw new Error('missing argument');

const requireFromCore = createRequire(resolve(import.meta.dirname, '../../apps/core/package.json'));
const { DBOS } = await import(pathToFileURL(requireFromCore.resolve('@dbos-inc/dbos-sdk')).href);

const wf = DBOS.registerWorkflow(
  async () => DBOS.runStep(() => Promise.resolve('step-ok'), { name: 'pb3-step' }),
  { name: 'pb3Workflow' },
);

async function attempt(label, query) {
  const url = `postgres://postgres:${encodeURIComponent(password)}@${host}:${port}/pb3_dbos?${query}`;
  DBOS.setConfig({
    name: 'pb3',
    systemDatabaseUrl: url,
    applicationVersion: 'pb3',
    runMigrations: true,
    logLevel: 'error',
  });
  try {
    await DBOS.launch();
    const out = await wf();
    await DBOS.shutdown({ deregister: false });
    return { label, launched: true, workflow: out };
  } catch (error) {
    try {
      await DBOS.shutdown({ deregister: false });
    } catch {
      /* the launch already failed */
    }
    return {
      label,
      launched: false,
      error: `${error?.name ?? 'Error'}: ${String(error?.message ?? error).slice(0, 160)}`,
    };
  }
}

const results = [
  await attempt('good CA, verify-full', `sslmode=verify-full&sslrootcert=${encodeURIComponent(goodCa)}`),
  await attempt(
    'control: wrong CA, verify-full',
    `sslmode=verify-full&sslrootcert=${encodeURIComponent(wrongCa)}`,
  ),
  await attempt('control: verify-full with no sslrootcert (system CAs only)', 'sslmode=verify-full'),
];
for (const r of results) console.log(JSON.stringify(r));
const pass = results[0].launched === true && results[1].launched === false && results[2].launched === false;
console.log(JSON.stringify({ PB3: pass ? 'PASS' : 'FAIL' }));
process.exit(pass ? 0 : 1);
