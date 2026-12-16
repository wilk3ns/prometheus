// Throwaway smoke support (T8 P5b-4b), NOT the founder's init (P5c): writes the SECRET FILES of one smoke stack into a staging directory, one sub-directory per secret volume. The values are drawn from the
// production secret-set generator (the same formats the real validators read), using the environment Compose renders for core and ops-api, so the set can never drift from the names the processes read.
// Certificates are not made here (provision.sh issues them inside a container). Run: node --conditions=@prometheus/source --import tsx tests/selfhost/stage-secrets.mjs <stage-dir>
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const stage = process.argv[2];
if (stage === undefined) throw new Error('usage: stage-secrets.mjs <stage-dir>');

const { loadProdCoreConfig } = await import('../../packages/config/src/index.ts');
const { generateSecretSet } = await import('../../apps/core/src/composition/prod-secret-set.ts');

const rendered = spawnSync(
  'docker',
  [
    'compose',
    '-p',
    'prometheus-selfhost-smoke',
    '-f',
    'deploy/selfhost/compose.yaml',
    '-f',
    'deploy/selfhost/compose.rehearsal.yaml',
    '--env-file',
    'deploy/selfhost/smoke.env',
    'config',
    '--format',
    'json',
  ],
  { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
);
if (rendered.status !== 0) throw new Error(`docker compose config failed: ${rendered.stderr}`);
const services = JSON.parse(rendered.stdout).services;

const config = loadProdCoreConfig(services.core.environment);
const set = generateSecretSet(config);

const volumes = new Map();
const put = (volume, name, value) => {
  const dir = join(stage, volume);
  mkdirSync(join(dir, ...name.split('/').slice(0, -1)), { recursive: true });
  writeFileSync(join(dir, name), value, { mode: 0o600 });
  volumes.set(volume, true);
};
const token = (bytes) => randomBytes(bytes).toString('base64url');

for (const entry of set) {
  if (entry.value === undefined) continue;
  if (entry.services.includes('core')) put('secrets_core', entry.name, entry.value);
  if (entry.services.includes('ops-api')) put('secrets_ops_api', entry.name, entry.value);
}

// the logins migrate sets (it holds all six; pg_admin_password is also the server's POSTGRES_PASSWORD_FILE)
const logins = [
  'app_core_db_password',
  'dbos_sys_db_password',
  'tel_ingest_login_db_password',
  'ops_api_server_db_password',
];
for (const name of logins) put('secrets_migrate', name, set.find((e) => e.name === name).value);
const admin = token(24);
put('secrets_migrate', 'pg_admin_password', admin);
put('secrets_pg', 'pg_admin_password', admin);
put('secrets_migrate', 'wiki_writer_db_password', token(24));

// Valkey: the password the clients read, and the one-line fragment its configuration includes
const valkey = set.find((e) => e.name === 'valkey_password').value;
put('secrets_valkey', 'valkey_password', valkey);
put('secrets_valkey', 'valkey-auth.conf', `requirepass ${valkey}\n`);

// MinIO's root credential (files, read through MINIO_ROOT_*_FILE)
put('secrets_minio', 'root_user', `root-${randomBytes(6).toString('hex')}`);
put('secrets_minio', 'root_password', token(24));

// the empty volumes the certificates go into
for (const volume of ['secrets_web_ssr', 'secrets_edge', 'secrets_mailpit']) {
  mkdirSync(join(stage, volume), { recursive: true });
  volumes.set(volume, true);
}
console.log(
  JSON.stringify({ volumes: [...volumes.keys()], secrets: set.filter((e) => e.value !== undefined).length }),
);
