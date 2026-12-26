import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SelfhostError } from './errors.js';
import {
  SERVICE_TABLE,
  everyVolume,
  manifestVolumes,
  secretOwners,
  volumesOf,
  volumesOfKind,
  type ServiceTable,
  type VolumeKind,
} from '../service-table.mjs';
import type { VolumeOwner } from './owners.js';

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
/**
 * The probe projects of the tests and the proofs: `prometheus-probe-p<part>` and a tail of lower-case words, ONE pattern for every part (T8 P6-3; it was a list of part numbers). The part starts with a
 * digit, so `prometheus-probe`, `prometheus-probe-` and `prometheus-probe-x` are outside it, and so is every real name (the founder's project, the smoke, the dev stack).
 */
export const PROBE_PROJECT = /^prometheus-probe-p[0-9][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ALLOWED_PROJECT = new RegExp(
  `^(?:prometheus-selfhost|prometheus-selfhost-smoke|${PROBE_PROJECT.source.slice(1, -1)})$`,
);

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

/**
 * What the CLI writes on the Windows disk: the folder `generated` (git-ignored) with the non-secret settings file, the lock, the public CA certificate and the thumbprint record of the last trust; and,
 * outside the program folder, the folder the core exports the erasure record into.
 */
export interface Paths {
  readonly generated: string;
  readonly settings: string;
  readonly lock: string;
  readonly edgeCaCopy: string;
  /** The thumbprint of the edge CA the last `trust` exported. It lives OUTSIDE the volumes and survives a purge, so `trust --remove` still knows what to remove afterwards. */
  readonly trustRecord: string;
  /** Where the exports of the erasure record go unless `init --erasures-dir` (or `restore --erasures`) names another folder. */
  readonly erasures: string;
}

const GENERATED_ROOT = join(SELFHOST_DIR, 'generated');

export function pathsFor(project: string, generatedRoot: string = GENERATED_ROOT): Paths {
  const generated = join(generatedRoot, project);
  // only the founder's own deployment keeps something in the home folder; a scratch one is thrown away with its files
  const kept = project === DEFAULT_PROJECT && generatedRoot === GENERATED_ROOT;
  return {
    erasures: join(kept ? homedir() : tmpdir(), 'prometheus-erasures', project),
    generated,
    settings: join(generated, 'stack.settings'),
    lock: join(generated, 'cli.lock'),
    edgeCaCopy: join(generated, 'edge-ca.pem'),
    trustRecord: join(generated, 'trusted-ca.json'),
  };
}

/** The names the CLI itself addresses (the rest of the volume layout is the table's: `service-table.mjs`). */
export const STATE_VOLUME = 'init_state';
export const PKI_VOLUME = 'pki_public';
export const CADDY_VOLUME = 'caddy_data';

export type Mode = 'rehearsal' | 'live';

/**
 * What a deployment is made of, as ONE value derived from ONE table (`service-table.mjs`): the volumes of each mode, every volume the project may own, the volumes the manifest covers and the owner
 * of every secret volume. `init`, `up`, `status`, the purge and the owner table all read this; a test passes another table to prove what an addition does.
 */
export interface VolumeLayout {
  readonly table: ServiceTable;
  /** The volumes a deployment of this mode has, `init_state` first. */
  readonly volumesFor: (mode: Mode) => readonly string[];
  /** Every volume the project may own, in either mode (purge removes whatever of these exists, as one set). */
  readonly every: readonly string[];
  /** The volumes whose files the manifest covers: what `init`, `up` and `status` inspect. */
  readonly manifest: readonly string[];
  /** Who owns the files of each secret volume (the uid and gid of its service). */
  readonly owners: Readonly<Record<string, VolumeOwner>>;
  /** The volume `name` belongs to one of these kinds. */
  readonly ofKind: (kind: VolumeKind) => readonly string[];
}

export function layoutOf(table: ServiceTable): VolumeLayout {
  return {
    table,
    volumesFor: (mode) => volumesOf(mode, table),
    every: everyVolume(table),
    manifest: manifestVolumes(table),
    owners: secretOwners(table),
    ofKind: (kind) => volumesOfKind(kind, table),
  };
}

export const LAYOUT: VolumeLayout = layoutOf(SERVICE_TABLE);
export const volumesFor = (mode: Mode): readonly string[] => LAYOUT.volumesFor(mode);
/** Every volume the project may own, in either mode. */
export const EVERY_VOLUME: readonly string[] = LAYOUT.every;
/** The volumes whose files the manifest covers (the init record, the authorities and public certificates, every secret volume): what `init`, `up` and `status` inspect. */
export const MANIFEST_VOLUMES: readonly string[] = LAYOUT.manifest;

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
