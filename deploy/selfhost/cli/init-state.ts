import type { EdgeMode } from '@prometheus/config';
import { SelfhostError } from './errors.js';
import type { Mode } from './layout.js';

/**
 * `init.json` on the `init_state` volume: what this deployment IS. One deployment has one mode for life (coordinator ruling M-7): the mode and the domain recorded here are the ones `up`
 * compares every later start against (`DEPLOYMENT_FACTS_MISMATCH`). `in_progress` is the intent record written BEFORE anything else, so a half-finished run is recognised and resumed, never
 * mistaken for volumes of an unknown origin. `upgrading` is the same idea for a deployment that already exists and gains something (a volume, a setting): it is written first, keeps the OLD
 * manifest (so every recorded file is verified again on a resume) and is replaced by `complete` only when everything is there.
 *
 * Format 2 (T8 P6-1, R1 S-1) records the VOLUME SET the deployment owns and the version of the settings migrations applied. A volume that is recorded and absent is a loss (the secrets no
 * longer match each other: refused); a volume the table declares that is not recorded is an addition (created). Format 1 (the first versions) recorded no set: it is read as exactly the
 * fourteen volumes of commit f26a3ae, {@link LEGACY_V1_VOLUMES}. The record is written in format 2 only when something is added or migrated, so a deployment that gains nothing keeps its format-1
 * record and an older program can still read it.
 *
 * An OLDER program (format 1 only) that meets a format-2 record stops in `parseInitState` with "init.json is not a format-1 init state" before it writes anything: `init`, `up` and `status`
 * refuse (its own words: "Unexpected problem", exit 1) and change nothing; `down` and `down --purge-data` never read the record and still work.
 */
export type { EdgeMode };

export const INIT_STATE_FORMAT = 2;

export type InitStatus = 'in_progress' | 'upgrading' | 'complete';

export interface InitState {
  /** The format the record was READ in (1 or 2); it is always WRITTEN as 2. */
  readonly format: 1 | 2;
  /** One value per generation: a deployment never mixes the files of two. */
  readonly generation: string;
  readonly status: InitStatus;
  readonly project: string;
  readonly mode: Mode;
  readonly edgeMode: EdgeMode;
  readonly domain: string;
  readonly createdAt: string;
  readonly completedAt: string | null;
  /** The volumes this deployment owns, as recorded when it was last `complete` (empty while its very first run is `in_progress`). */
  readonly volumes: readonly string[];
  /** Version of the settings migrations applied to this deployment's settings file (0: none yet). */
  readonly settingsVersion: number;
  /** path to hash prefix (`null`: judged by its certificate), set when `status` is `complete` (kept unchanged while `upgrading`). */
  readonly files: Readonly<Record<string, string | null>>;
  /** The folder of this computer the exports of the erasure record go into. Absent in a record written before the exports existed (T8 P17.3): that deployment is upgraded. */
  readonly erasuresExportDir?: string;
  /** A secret change that has not finished (`selfhost:secret`): the intent record a killed run is resumed from. Absent otherwise. */
  readonly rotation?: PendingRotation;
  /**
   * A restore that has not finished (`selfhost:restore`): written before anything is restored and removed only after the erasures were applied again and the compliance records verified. While it is here,
   * the data on the volumes may still hold people who were erased, so nothing starts or reads it. There is no resume: the deployment is purged and restored again.
   */
  readonly restore?: PendingRestore;
}

export interface PendingRestore {
  readonly startedAt: string;
  /** When the backup that is being restored was written. */
  readonly backupCreatedAt: string;
}

/**
 * `staged`: the new value is kept in `init_state` and the volumes may hold a mix of old and new (roll forward). `written`: every volume and the manifest hold the new value (written together, in one
 * atomic replacement of this record); the services that read it are still to be recreated.
 */
export interface PendingRotation {
  readonly name: string;
  readonly phase: 'staged' | 'written';
  readonly startedAt: string;
}

/** The volume set a format-1 record stands for: the fourteen volumes of f26a3ae (thirteen live: no Mailpit). Frozen for ever; it is NOT derived from the table, which grows. */
export const LEGACY_V1_VOLUMES: Readonly<Record<Mode, readonly string[]>> = Object.freeze({
  rehearsal: Object.freeze([
    'init_state',
    'pki_public',
    'caddy_data',
    'pg_data',
    'minio_data',
    'secrets_pg',
    'secrets_valkey',
    'secrets_minio',
    'secrets_migrate',
    'secrets_core',
    'secrets_ops_api',
    'secrets_web_ssr',
    'secrets_edge',
    'secrets_mailpit',
  ]),
  live: Object.freeze([
    'init_state',
    'pki_public',
    'caddy_data',
    'pg_data',
    'minio_data',
    'secrets_pg',
    'secrets_valkey',
    'secrets_minio',
    'secrets_migrate',
    'secrets_core',
    'secrets_ops_api',
    'secrets_web_ssr',
    'secrets_edge',
  ]),
});

interface RawState {
  format?: unknown;
  generation?: unknown;
  status?: unknown;
  project?: unknown;
  mode?: unknown;
  edgeMode?: unknown;
  domain?: unknown;
  createdAt?: unknown;
  completedAt?: unknown;
  volumes?: unknown;
  settingsVersion?: unknown;
  files?: unknown;
  erasuresExportDir?: unknown;
  rotation?: unknown;
  restore?: unknown;
}

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

export function parseInitState(text: string): InitState | undefined {
  if (text.trim() === '') return undefined;
  const raw = JSON.parse(text) as RawState | null;
  const format = raw?.format;
  if (typeof format === 'number' && format > INIT_STATE_FORMAT)
    throw new SelfhostError(
      'INIT_STATE_UNSUPPORTED',
      `This deployment's record is in format ${String(format)}, written by a newer version of this program, so this version does not touch it.`,
      'Update the program (git pull), then run the command again. Nothing was changed.',
    );
  if (
    raw === null ||
    (format !== 1 && format !== 2) ||
    typeof raw.generation !== 'string' ||
    (raw.status !== 'in_progress' &&
      raw.status !== 'complete' &&
      !(format === 2 && raw.status === 'upgrading')) ||
    typeof raw.project !== 'string' ||
    (raw.mode !== 'rehearsal' && raw.mode !== 'live') ||
    (raw.edgeMode !== 'localhost' && raw.edgeMode !== 'acme' && raw.edgeMode !== 'cloudflare') ||
    typeof raw.domain !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    typeof raw.files !== 'object' ||
    raw.files === null ||
    (raw.erasuresExportDir !== undefined && typeof raw.erasuresExportDir !== 'string') ||
    (format === 2 && (!isStringArray(raw.volumes) || typeof raw.settingsVersion !== 'number'))
  )
    throw new Error('init.json is not a valid init state');
  return {
    format,
    generation: raw.generation,
    status: raw.status,
    project: raw.project,
    mode: raw.mode,
    edgeMode: raw.edgeMode,
    domain: raw.domain,
    createdAt: raw.createdAt,
    completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : null,
    // format 1 recorded no set: the deployment IS the fourteen volumes of f26a3ae (an unfinished first run owns none yet)
    volumes:
      format === 2
        ? (raw.volumes as string[])
        : raw.status === 'complete'
          ? [...LEGACY_V1_VOLUMES[raw.mode]]
          : [],
    settingsVersion: format === 2 ? (raw.settingsVersion as number) : 0,
    files: raw.files as Readonly<Record<string, string | null>>,
    ...(raw.erasuresExportDir === undefined ? {} : { erasuresExportDir: raw.erasuresExportDir }),
    ...(raw.rotation === undefined ? {} : { rotation: parseRotation(raw.rotation) }),
    ...(raw.restore === undefined ? {} : { restore: parseRestore(raw.restore) }),
  };
}

function parseRotation(value: unknown): PendingRotation {
  const r = value as Partial<PendingRotation> | null;
  if (
    r === null ||
    typeof r.name !== 'string' ||
    (r.phase !== 'staged' && r.phase !== 'written') ||
    typeof r.startedAt !== 'string'
  )
    throw new Error('init.json holds an unreadable secret change');
  return { name: r.name, phase: r.phase, startedAt: r.startedAt };
}

function parseRestore(value: unknown): PendingRestore {
  const r = value as Partial<PendingRestore> | null;
  if (r === null || typeof r.startedAt !== 'string' || typeof r.backupCreatedAt !== 'string')
    throw new Error('init.json holds an unreadable restore');
  return { startedAt: r.startedAt, backupCreatedAt: r.backupCreatedAt };
}

/** A deployment whose restore did not finish is never started, copied or changed: erased people may still be in it. */
export const restoreInterrupted = (project: string): SelfhostError =>
  new SelfhostError(
    'RESTORE_INTERRUPTED',
    'A restore into this deployment did not finish, so its data may still hold people who were erased.',
    `Remove it and restore again: pnpm selfhost:down --purge-data --no-erasures-export --confirm ${project}, then pnpm selfhost:restore. The backup is not touched.`,
  );

/** Nothing else changes a deployment while one of its secrets is half changed. */
export const rotationInterrupted = (name: string): SelfhostError =>
  new SelfhostError(
    'ROTATION_INTERRUPTED',
    `A change of the secret ${name} was interrupted and is not finished.`,
    'Run pnpm selfhost:secret resume; it finishes the change and starts the services again.',
  );

/** Always format 2: whatever is written is a record the table-aware program owns. */
export const serialiseInitState = (state: InitState): string =>
  `${JSON.stringify({ ...state, format: INIT_STATE_FORMAT }, null, 2)}\n`;

/** The facts a request must not change (everything else of the settings, such as a port, may). */
export interface RequestedFacts {
  readonly mode: Mode;
  readonly edgeMode: EdgeMode;
  readonly domain: string;
}

export function factDifferences(
  state: Pick<InitState, 'mode' | 'edgeMode' | 'domain'>,
  requested: RequestedFacts,
): string[] {
  const out: string[] = [];
  if (state.mode !== requested.mode)
    out.push(`mode: this deployment is ${state.mode}, not ${requested.mode}`);
  if (state.edgeMode !== requested.edgeMode)
    out.push(`edge mode: this deployment uses ${state.edgeMode}, not ${requested.edgeMode}`);
  if (state.domain !== requested.domain)
    out.push(`domain: this deployment is ${state.domain}, not ${requested.domain}`);
  return out;
}
