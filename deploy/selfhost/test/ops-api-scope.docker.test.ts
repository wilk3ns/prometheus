// T8 P8b: what the ops-api CONTAINER holds, on the real service definition of compose.yaml (its mounts, environment, networks and image) over a real MinIO with the real `selfhost:init` and `minio-init`.
// Project `prometheus-probe-p8b-os`; every Docker object is named `prometheus-probe-p8b-*` and removed by exact name; the founder's project is never named. The ops-api is started with a sleeping command in
// place of its server (no database is needed for this question) and the runner is handed to `node` inside it. Controls: the same runner in the CORE's container, which holds the application key, turns both
// judges red.
//   pnpm test:selfhost      (needs Docker Desktop and the images `prometheus-probe-p8b/{core,ops-api}:p8b`, see the README "T8 P8b")
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OPS_API_SECRETS } from '../../../apps/core/src/composition/prod-secrets.js';
import { PLACEHOLDER_IMAGES } from '../cli/compose.js';
import { DockerCli } from '../cli/docker.js';
import { runInit } from '../cli/init.js';
import { composeHead, pathsFor, pinnedImage, postgresImage } from '../cli/layout.js';
import { root } from '../proof/minio-matrix.mjs';
import {
  SEED_SCRIPT,
  judgeAccess,
  judgeInventory,
  judgeMounts,
  probeContainer,
  secretHashes,
} from '../proof/ops-api-scope.mjs';
import { SERVICE_TABLE, volumesOfKind } from '../service-table.mjs';
import { sweepStaleProbes } from './probe-sweep.js';

const PROJECT = 'prometheus-probe-p8b-os';
const CORE_IMAGE = process.env['SELFHOST_TEST_CORE_IMAGE'] ?? 'prometheus-probe-p8b/core:p8b';
const OPS_API_IMAGE = process.env['SELFHOST_TEST_OPS_API_IMAGE'] ?? 'prometheus-probe-p8b/ops-api:p8b';
const MINIO_IMAGE = pinnedImage(/cgr\.dev\/chainguard\/minio@sha256:[0-9a-f]{64}/);
const OPS = 'prometheus-probe-p8b-os-opsapi';
const CORE = 'prometheus-probe-p8b-os-core';
const NETWORK_ENV = {
  SELFHOST_DATA_SUBNET: '172.29.171.0/24',
  SELFHOST_POSTGRES_ADDRESS: '172.29.171.2',
  SELFHOST_VALKEY_ADDRESS: '172.29.171.3',
  SELFHOST_MINIO_ADDRESS: '172.29.171.4',
  SELFHOST_FRONT_SUBNET: '172.29.172.0/24',
  SELFHOST_CORE_ADDRESS: '172.29.172.10',
  SELFHOST_WEB_SSR_ADDRESS: '172.29.172.11',
  SELFHOST_OPS_FRONT_SUBNET: '172.29.173.0/24',
  SELFHOST_OPS_API_ADDRESS: '172.29.173.10',
};

const docker = new DockerCli();
const sh = (args: string[]) => {
  const result = spawnSync('docker', args, {
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
  return { code: result.status ?? 1, out: result.stdout ?? '', err: result.stderr ?? '' };
};
const imagesPresent = [CORE_IMAGE, OPS_API_IMAGE].every(
  (image) => sh(['image', 'inspect', image]).code === 0,
);
const work = mkdtempSync(join(tmpdir(), 'selfhost-scope-docker-'));
const paths = pathsFor(PROJECT, work);
const compose = (args: string[]) =>
  spawnSync('docker', [...composeHead(PROJECT, 'rehearsal', paths.settings), ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      MSYS_NO_PATHCONV: '1',
      ...PLACEHOLDER_IMAGES,
      PROMETHEUS_CORE_IMAGE: CORE_IMAGE,
      PROMETHEUS_OPS_API_IMAGE: OPS_API_IMAGE,
      ...NETWORK_ENV,
    },
  });
/** The service's own definition with a sleeping command instead of its server: the same image, user, mounts, environment and networks. */
const standIn = (service: string, name: string): void => {
  const run = compose([
    'run',
    '-d',
    '--no-deps',
    '--name',
    name,
    service,
    'node',
    '-e',
    'setInterval(() => {}, 1000)',
  ]);
  if (run.status !== 0) throw new Error(`${service} did not start: ${run.stderr}`);
};

const row = (service: string) => {
  const found = SERVICE_TABLE.find((entry) => entry.service === service);
  if (found === undefined) throw new Error(`no row ${service}`);
  return found;
};

const sweep = (): void => sweepStaleProbes('prometheus-probe-p8b-os-');
const removeAll = (): void => {
  compose(['down', '--remove-orphans']);
  for (const name of [OPS, CORE]) sh(['rm', '-f', name]);
  for (const name of sh(['volume', 'ls', '--format', '{{.Name}}']).out.split('\n'))
    if (name.startsWith(`${PROJECT}_`)) sh(['volume', 'rm', name]);
  for (const name of sh(['network', 'ls', '--format', '{{.Name}}']).out.split('\n'))
    if (name.startsWith(`${PROJECT}_`)) sh(['network', 'rm', name]);
};

beforeAll(async () => {
  if (!imagesPresent) return;
  sweep();
  removeAll();
  await runInit(
    { docker, project: PROJECT, paths, say: () => undefined },
    { httpsPort: 18643, httpPort: 18680, mailpitPort: 18926 },
  );
  const up = compose(['up', '-d', '--wait', '--wait-timeout', '120', '--no-deps', 'minio']);
  if (up.status !== 0) throw new Error(`minio did not start: ${up.stderr}`);
  const init = compose(['run', '--rm', '--no-deps', 'minio-init']);
  if (init.status !== 0) throw new Error(`minio-init failed: ${init.stdout}\n${init.stderr}`);
  const seeded = root({
    project: PROJECT,
    minioImage: MINIO_IMAGE,
    script: SEED_SCRIPT,
    tag: 'os-seed',
  });
  if (seeded.code !== 0) throw new Error(`seeding failed: ${seeded.err}`);
  standIn('ops-api', OPS);
  standIn('core', CORE);
}, 600_000);

afterAll(() => {
  removeAll();
  rmSync(work, { recursive: true, force: true });
});

const forbidden = () =>
  secretHashes({
    project: PROJECT,
    volumes: volumesOfKind('secret'),
    image: postgresImage(),
    name: 'prometheus-probe-p8b-os-read',
  }).filter((file) => !(OPS_API_SECRETS as readonly string[]).includes(file.name));
const judgeBoth = (container: string, userEnv: string, keyFile: string) => {
  const probe = probeContainer({ container, userEnv, keyFile });
  return {
    probe,
    inventory: judgeInventory({
      inventory: probe.inventory,
      allowedFiles: OPS_API_SECRETS,
      requiredFiles: ['s3_ops_read_secret_access_key', 'ops_api_server_db_password'],
      forbidden: forbidden(),
    }),
    mounts: judgeMounts({ mounts: probe.mounts, row: row('ops-api'), project: PROJECT }),
    access: judgeAccess(probe.access),
  };
};

(imagesPresent ? describe : describe.skip)(
  '[ENG-T8 P8b][ADR-S-T8-05/-06] the ops-api container holds and can do only what its row allows',
  () => {
    it('the stack really has the secrets the ops-api must not hold (the check is not vacuous)', () => {
      const names = forbidden().map((file) => file.name);
      for (const name of [
        'root_password',
        's3_app_secret_access_key',
        's3_secret_access_key',
        's3_curator_secret_access_key',
        'app_core_db_password',
      ])
        expect(names).toContain(name);
    });

    it('secrets, environment and mounts are within the row; with its real key it GETs a clean-vault object by presigned link and nothing else', () => {
      const { probe, inventory, mounts, access } = judgeBoth(
        OPS,
        'S3_OPS_READ_USER',
        's3_ops_read_secret_access_key',
      );
      expect(probe.code, probe.output).toBe(0);
      expect(inventory).toEqual([]);
      expect(mounts).toEqual([]);
      expect(access).toEqual([]);
      expect(probe.access).toHaveLength(16);
      expect(new URL(probe.publicLink ?? '').host).toBe('blob.prometheusedu.localhost:18643');
    }, 300_000);

    it('CONTROL: the core container, which holds the application key, turns every judge red', () => {
      const { probe, inventory, mounts, access } = judgeBoth(
        CORE,
        'S3_ACCESS_KEY_ID',
        's3_secret_access_key',
      );
      expect(probe.code, probe.output).toBe(0);
      expect(inventory).toContain('secret file outside the row: s3_secret_access_key');
      expect(inventory).toContain('variable S3_ACCESS_KEY_ID is not for this service');
      expect(inventory.some((p) => p.includes('app_core_db_password'))).toBe(true);
      expect(mounts.some((p) => p.includes('secrets_core'))).toBe(true);
      for (const cell of ['clean-vault list', 'clean-vault put', 'clean-vault delete', 'exports get'])
        expect(
          access.some((p) => p.startsWith(`${cell}: expected refused, got allowed`)),
          cell,
        ).toBe(true);
    }, 300_000);
  },
);
