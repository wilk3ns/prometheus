// Throwaway smoke support (T8 P5b-4b), NOT the founder's init (P5c): creates the named volumes of the smoke project (with the Compose labels, so `down -v` removes them), stages the secrets, and runs
// provision.sh in a network-less container that fills the volumes. The staging directory holds secrets in clear and is deleted by the caller (smoke.mjs) when the run ends.
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PROJECT = 'prometheus-selfhost-smoke';
export const VOLUMES = [
  'pg_data',
  'minio_data',
  'caddy_data',
  'secrets_pg',
  'secrets_valkey',
  'secrets_minio',
  'secrets_migrate',
  'secrets_core',
  'secrets_ops_api',
  'secrets_web_ssr',
  'secrets_edge',
  'secrets_mailpit',
  'pki_public',
];
const root = fileURLToPath(new URL('../../', import.meta.url));
const POSTGRES_IMAGE =
  'pgvector/pgvector@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd';

const docker = (args, options = {}) => {
  const result = spawnSync('docker', args, { encoding: 'utf8', ...options });
  if (result.status !== 0)
    throw new Error(
      `docker ${args.slice(0, 3).join(' ')} failed (${String(result.status)}): ${result.stderr}`,
    );
  return result.stdout;
};

/** Creates the volumes (idempotent), stages the secrets into `stage` and fills the volumes. Returns the provisioner's own report (one line per installed file). */
export function provision(stage) {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const staged = spawnSync(
    'node',
    ['--conditions=@prometheus/source', '--import', 'tsx', 'tests/selfhost/stage-secrets.mjs', stage],
    { cwd: root, encoding: 'utf8' },
  );
  if (staged.status !== 0) throw new Error(`stage-secrets failed: ${staged.stderr}`);
  const mounts = [];
  for (const volume of VOLUMES) {
    docker([
      'volume',
      'create',
      '--label',
      `com.docker.compose.project=${PROJECT}`,
      '--label',
      `com.docker.compose.volume=${volume}`,
      `${PROJECT}_${volume}`,
    ]);
    if (volume !== 'pg_data' && volume !== 'minio_data')
      mounts.push('-v', `${PROJECT}_${volume}:/vol/${volume}`);
  }
  return docker(
    [
      'run',
      '--rm',
      '--name',
      'prometheus-probe-p5b4b-provision',
      '--network',
      'none',
      '--entrypoint',
      'sh',
      '-v',
      `${stage}:/in:ro`,
      '-v',
      `${root}tests/selfhost/provision.sh:/provision.sh:ro`,
      ...mounts,
      POSTGRES_IMAGE,
      '/provision.sh',
    ],
    { env: { ...process.env, MSYS_NO_PATHCONV: '1' } },
  );
}
