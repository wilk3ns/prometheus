// RUNS INSIDE A CONTAINER (bundled by `bundle.ts`, piped to `node -` on standard input; never copied to the Windows disk, never part of an image): draws the secret set of the stack from the
// production generator and writes it straight into the mounted volumes. No value is printed: the report names files and actions only.
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { loadProdCoreConfig } from '@prometheus/config';
import {
  drawToken,
  freshSandboxJobKey,
  generateSecretSet,
  publicJwkOf,
} from '../../../../apps/core/src/composition/prod-secret-set.js';

interface Owner {
  readonly uid: number;
  readonly gid: number;
}
const owners = JSON.parse(requiredEnv('OWNERS_JSON')) as Record<string, Owner>;
const volumes = JSON.parse(requiredEnv('VOLUMES_JSON')) as string[];
const coreEnv = JSON.parse(requiredEnv('CORE_ENV_JSON')) as Record<string, string>;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

const root = (volume: string): string => `/vol/${volume}`;
const ownerOf = (volume: string): Owner => {
  const owner = owners[volume];
  if (owner === undefined) throw new Error(`no owner is defined for volume ${volume}`);
  return owner;
};
const report = (volume: string, name: string, action: string): void => {
  console.log(JSON.stringify({ volume, name, action }));
};

function readExisting(volume: string, name: string): string | undefined {
  const path = join(root(volume), name);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** A stale half-write of an interrupted run (a `.tmp-` file) is never trusted: it is removed before anything is written. */
function removeLeftovers(volume: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.startsWith('.tmp-')) rmSync(path);
    }
  };
  if (existsSync(root(volume))) walk(root(volume));
}

/** Writes one file with the owner and mode it must have: created when missing, never overwritten; mode and owner of an existing file are put right. */
function install(volume: string, name: string, value: string, fileMode = 0o400): void {
  const owner = ownerOf(volume);
  const path = join(root(volume), name);
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (existsSync(path)) {
    const stat = statSync(path);
    if (stat.uid !== owner.uid || stat.gid !== owner.gid || (stat.mode & 0o777) !== fileMode) {
      chownSync(path, owner.uid, owner.gid);
      chmodSync(path, fileMode);
      report(volume, name, 'repaired');
    } else report(volume, name, 'kept');
    return;
  }
  const temporary = join(parent, `.tmp-${randomBytes(6).toString('hex')}`);
  writeFileSync(temporary, value, { mode: 0o600, flag: 'wx' });
  chownSync(temporary, owner.uid, owner.gid);
  chmodSync(temporary, fileMode);
  renameSync(temporary, path);
  report(volume, name, 'created');
}

/** Every directory of a secret volume belongs to its service and may be read and entered only (0500). */
function sealDirectories(volume: string): void {
  const owner = ownerOf(volume);
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory()) walk(join(dir, entry.name));
    chownSync(dir, owner.uid, owner.gid);
    chmodSync(dir, 0o500);
  };
  walk(root(volume));
}

/** The value one name has in any of its volumes (an interrupted earlier run may have written some of them), else the fresh one. */
function sharedValue(names: readonly { volume: string; name: string }[], fresh: string): string {
  for (const target of names) {
    const existing = readExisting(target.volume, target.name);
    if (existing !== undefined && existing !== '') return existing;
  }
  return fresh;
}

for (const volume of volumes) {
  mkdirSync(root(volume), { recursive: true });
  removeLeftovers(volume);
}

const config = loadProdCoreConfig(coreEnv);
const set = generateSecretSet(config);
const byName = new Map(set.map((entry) => [entry.name, entry]));
const volumeOf = { core: 'secrets_core', 'ops-api': 'secrets_ops_api' } as const;

// 1. the secrets of the core and the ops-api: ONE value per name, in every volume that reads it
for (const entry of set) {
  if (entry.value === undefined) continue;
  const targets = entry.services.map((service) => ({ volume: volumeOf[service], name: entry.name }));
  const value = sharedValue(targets, entry.value);
  for (const target of targets) install(target.volume, target.name, value);
}

const generated = (name: string): string => {
  const entry = byName.get(name);
  if (entry?.value === undefined) throw new Error(`the secret set has no value for ${name}`);
  return entry.value;
};

// the sandbox's job keypair (T8 P6-4): the private half in the core's volume ONLY (it signs), the public half derived from it in the sandbox's volume (it verifies)
const jobKey = sharedValue(
  [{ volume: 'secrets_core', name: 'sandbox_job_signing_private_jwk' }],
  freshSandboxJobKey(),
);
install('secrets_core', 'sandbox_job_signing_private_jwk', jobKey);
install('secrets_sandbox', 'job_public_jwk', publicJwkOf(jobKey));

// 2. the logins `migrate` sets, and the administrator password the Postgres server starts with
const loginNames = [
  'app_core_db_password',
  'dbos_sys_db_password',
  'tel_ingest_login_db_password',
  'ops_api_server_db_password',
];
for (const name of loginNames) {
  const value = sharedValue(
    [
      { volume: 'secrets_migrate', name },
      { volume: 'secrets_core', name },
      { volume: 'secrets_ops_api', name },
    ],
    generated(name),
  );
  install('secrets_migrate', name, value);
}
const admin = sharedValue(
  [
    { volume: 'secrets_migrate', name: 'pg_admin_password' },
    { volume: 'secrets_pg', name: 'pg_admin_password' },
  ],
  drawToken('pg_admin_password', 24),
);
install('secrets_migrate', 'pg_admin_password', admin);
install('secrets_pg', 'pg_admin_password', admin);
install(
  'secrets_migrate',
  'wiki_writer_db_password',
  sharedValue(
    [{ volume: 'secrets_migrate', name: 'wiki_writer_db_password' }],
    drawToken('wiki_writer_db_password', 24),
  ),
);

// 3. Valkey: the password the clients read and the one-line fragment its configuration includes
const valkey = sharedValue(
  [
    { volume: 'secrets_valkey', name: 'valkey_password' },
    { volume: 'secrets_core', name: 'valkey_password' },
  ],
  generated('valkey_password'),
);
install('secrets_valkey', 'valkey_password', valkey);
install('secrets_valkey', 'valkey-auth.conf', `requirepass ${valkey}\n`);

// 4. MinIO's root credential (read through MINIO_ROOT_*_FILE by the server) and minio-init's own volume (T8 P6-3): the SAME root value copied (an existing one is read back from whichever volume has it,
// never drawn again), and the three keys of the users minio-init makes. The application's and the ops-read key are the ones the core and the ops-api already hold (an existing deployment keeps them);
// the curator's was drawn here first and is copied into the curator's own volume below. Only minio-init mounts this volume.
const initVolume = 'secrets_minio_init';
const rootUser = sharedValue(
  [
    { volume: 'secrets_minio', name: 'root_user' },
    { volume: initVolume, name: 'root_user' },
  ],
  `root-${randomBytes(6).toString('hex')}`,
);
const rootPassword = sharedValue(
  [
    { volume: 'secrets_minio', name: 'root_password' },
    { volume: initVolume, name: 'root_password' },
  ],
  drawToken('root_password', 24),
);
install('secrets_minio', 'root_user', rootUser);
install('secrets_minio', 'root_password', rootPassword);
install(initVolume, 'root_user', rootUser);
install(initVolume, 'root_password', rootPassword);
install(
  initVolume,
  's3_app_secret_access_key',
  sharedValue(
    [
      { volume: initVolume, name: 's3_app_secret_access_key' },
      { volume: 'secrets_core', name: 's3_secret_access_key' },
    ],
    generated('s3_secret_access_key'),
  ),
);
install(
  initVolume,
  's3_ops_read_secret_access_key',
  sharedValue(
    [
      { volume: initVolume, name: 's3_ops_read_secret_access_key' },
      { volume: 'secrets_ops_api', name: 's3_ops_read_secret_access_key' },
    ],
    generated('s3_ops_read_secret_access_key'),
  ),
);
const curatorKey = sharedValue(
  [
    { volume: initVolume, name: 's3_curator_secret_access_key' },
    { volume: 'secrets_curator', name: 's3_curator_secret_access_key' },
  ],
  drawToken('s3_curator_secret_access_key', 24),
);
install(initVolume, 's3_curator_secret_access_key', curatorKey);

// 5. the curator's own volume (T8 P6-6): copies of values that exist, never a new one. The database password `migrate` sets for `wiki_writer`, Valkey's, and the object-store key of the user minio-init makes
const curatorVolume = 'secrets_curator';
install(curatorVolume, 's3_curator_secret_access_key', curatorKey);
install(curatorVolume, 'valkey_password', valkey);
const wikiWriter = readExisting('secrets_migrate', 'wiki_writer_db_password');
if (wikiWriter === undefined) throw new Error('the wiki_writer password is missing from secrets_migrate');
install(curatorVolume, 'wiki_writer_db_password', wikiWriter);
// the model keys are the operator's: a live curator gets a copy of those the core holds, a rehearsal gets none
if (config.ai.mode === 'live')
  for (const name of ['openai_api_key', 'gemini_api_key']) {
    const value = readExisting('secrets_core', name);
    if (value !== undefined) install(curatorVolume, name, value);
  }

for (const volume of volumes) sealDirectories(volume);
