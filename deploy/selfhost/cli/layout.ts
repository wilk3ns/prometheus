import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SelfhostError } from './errors.js';

/** `src/` of the repository: the build context of the images and the base of every path below. */
export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const DEPLOY_DIR = join(REPO_ROOT, 'deploy');
export const SELFHOST_DIR = join(DEPLOY_DIR, 'selfhost');
export const COMPOSE_BASE = join(SELFHOST_DIR, 'compose.yaml');
export const COMPOSE_REHEARSAL = join(SELFHOST_DIR, 'compose.rehearsal.yaml');
/** The recorded model answers a rehearsal plays (mounted read-only into core) and the reviewed list of their hashes. */
export const CASSETTES_DIR = join(REPO_ROOT, 'cassettes');
export const CASSETTES_LIST = join(SELFHOST_DIR, 'cassettes.sha256');
export const DOCKERFILE = join(DEPLOY_DIR, 'images', 'Dockerfile');
export const CONTAINER_SCRIPTS = fileURLToPath(new URL('./container/', import.meta.url));

/** The one project of the founder. A second project name exists for the tests only, and only under the probe prefix. */
export const DEFAULT_PROJECT = 'prometheus-selfhost';
const ALLOWED_PROJECT = /^(prometheus-selfhost|prometheus-selfhost-smoke|prometheus-probe-p5c[a-z0-9-]*)$/;

export function resolveProject(requested: string | undefined): string {
  const project = requested ?? DEFAULT_PROJECT;
  if (!ALLOWED_PROJECT.test(project))
    throw new SelfhostError(
      'PROJECT_NAME_REFUSED',
      `The project name "${project}" is not one this tool may touch.`,
      'Leave SELFHOST_PROJECT unset: the project is prometheus-selfhost.',
    );
  return project;
}

/** Everything the CLI writes on the Windows disk, and nothing else, lives here (git-ignored): the non-secret settings file, the lock and the public CA certificate. */
export interface Paths {
  readonly generated: string;
  readonly settings: string;
  readonly lock: string;
  readonly edgeCaCopy: string;
}

export function pathsFor(project: string, generatedRoot: string = join(SELFHOST_DIR, 'generated')): Paths {
  const generated = join(generatedRoot, project);
  return {
    generated,
    settings: join(generated, 'stack.settings'),
    lock: join(generated, 'cli.lock'),
    edgeCaCopy: join(generated, 'edge-ca.pem'),
  };
}

/** The volumes of the project, as the compose file names them. `init_state` is the CLI's own and is not declared in the compose file. */
export const DATA_VOLUMES = ['pg_data', 'minio_data', 'valkey_data'] as const;
export const SECRET_VOLUMES = [
  'secrets_pg',
  'secrets_valkey',
  'secrets_minio',
  'secrets_migrate',
  'secrets_core',
  'secrets_ops_api',
  'secrets_web_ssr',
  'secrets_edge',
] as const;
export const REHEARSAL_SECRET_VOLUMES = ['secrets_mailpit'] as const;
export const STATE_VOLUME = 'init_state';
export const PKI_VOLUME = 'pki_public';
export const CADDY_VOLUME = 'caddy_data';

export type Mode = 'rehearsal' | 'live';

export function volumesFor(mode: Mode): readonly string[] {
  return [
    STATE_VOLUME,
    PKI_VOLUME,
    CADDY_VOLUME,
    'pg_data',
    'minio_data',
    ...SECRET_VOLUMES,
    ...(mode === 'rehearsal' ? REHEARSAL_SECRET_VOLUMES : []),
  ];
}

/** Every volume the project may own, in either mode (purge removes whatever of these exists, as one set). */
export const EVERY_VOLUME: readonly string[] = [
  ...new Set([...volumesFor('rehearsal'), ...volumesFor('live'), ...DATA_VOLUMES]),
];

export const volumeName = (project: string, volume: string): string => `${project}_${volume}`;

export function composeFiles(mode: Mode): readonly string[] {
  return mode === 'rehearsal' ? [COMPOSE_BASE, COMPOSE_REHEARSAL] : [COMPOSE_BASE];
}

/** `compose -p <project> -f ... --env-file <settings>`: the head of every compose call. */
export function composeHead(project: string, mode: Mode, settingsFile: string): string[] {
  return [
    'compose',
    '-p',
    project,
    ...composeFiles(mode).flatMap((file) => ['-f', file]),
    '--env-file',
    settingsFile,
  ];
}

const readText = (path: string): string => readFileSync(path, 'utf8');

/** A third-party image reference pinned in the compose file (the single source of its digest). */
export function pinnedImage(pattern: RegExp): string {
  const match = pattern.exec(readText(COMPOSE_BASE));
  if (match?.[0] === undefined) throw new Error(`compose.yaml pins no image matching ${String(pattern)}`);
  return match[0];
}

/** The Node base image the images are built on, pinned by digest (`deploy/images/base-digests.json`). */
export function nodeBaseImage(): string {
  const digests = JSON.parse(readText(join(DEPLOY_DIR, 'images', 'base-digests.json'))) as Record<
    string,
    string
  >;
  const digest = digests['node-alpine'];
  if (digest === undefined) throw new Error('base-digests.json has no node-alpine digest');
  return `node:24-alpine@${digest}`;
}

/** The Postgres image carries `openssl`: it issues the certificates (no network, no package download). */
export const postgresImage = (): string => pinnedImage(/pgvector\/pgvector@sha256:[0-9a-f]{64}/);

/** The volumes whose files the manifest covers (the init record, the authorities and public certificates, every secret volume): what `init`, `up` and `status` inspect. */
export const MANIFEST_VOLUMES: readonly string[] = [
  STATE_VOLUME,
  PKI_VOLUME,
  ...SECRET_VOLUMES,
  ...REHEARSAL_SECRET_VOLUMES,
];
