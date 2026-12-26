import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expiredExports } from '@prometheus/erasures-export';
import { erasuresExportsOf, type ErasuresExport } from '@prometheus/infra-ports';
import type { Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { runHelper } from './helper.js';
import { LAYOUT, postgresImage } from './layout.js';
import { assertOutsideProgram, BACKUP_RETENTION_DAYS } from './backup/format.js';

/**
 * The folder of this computer the core writes its daily exports of the erasure record into (T8 P17.3). It is on no Docker volume, so a purge keeps it, and a restore reads from it who was erased after the
 * backup. Compose mounts it into the core and into nothing else; the files are encrypted with a secret of the deployment.
 */

/** Its name inside a helper container. */
const MOUNT = 'erasures';

const unusable = (dir: string, details: readonly string[]): SelfhostError =>
  new SelfhostError(
    'ERASURES_DIR_UNUSABLE',
    `The application cannot write the record of erasures into ${dir}.`,
    'Connect its disk again, or choose a folder on a disk that is always there: pnpm selfhost:init --erasures-dir <folder>. Nothing was started.',
    details,
  );

/** The folder as Compose and `docker run --mount` take it: absolute, with forward slashes, outside the program folder. */
export function erasuresFolder(dir: string): string {
  const path = resolve(dir).replaceAll('\\', '/');
  if (/[,'"$\r\n]/.test(path))
    throw new SelfhostError(
      'INIT_INPUT_INVALID',
      `The folder ${path} has a comma, a quote or a dollar sign in its name, which Docker cannot mount.`,
      'Give another folder with --erasures-dir.',
    );
  assertOutsideProgram(path);
  return path;
}

interface FolderContext {
  readonly docker: Docker;
  readonly project: string;
}

const helper = (ctx: FolderContext, dir: string, script: readonly string[], user?: string) =>
  runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', ...script],
    mounts: [{ hostDir: dir, as: MOUNT, readOnly: false }],
    writes: true,
    ...(user === undefined ? {} : { user }),
  });

/**
 * Makes the folder and gives it to the core's user. Docker Desktop's shares keep no Linux owner, so whether the change of owner worked says nothing: a file written and removed AS the core is the proof.
 */
export async function prepareErasuresFolder(ctx: FolderContext, dir: string): Promise<void> {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw unusable(dir, [(error as Error).message]);
  }
  const core = LAYOUT.table.find((row) => row.service === 'core');
  if (core === undefined) throw new Error('the service table has no core');
  const owner = `${String(core.uid)}:${String(core.gid)}`;
  await helper(ctx, dir, [`chown ${owner} /vol/${MOUNT}; chmod 0755 /vol/${MOUNT}`]);
  const probe = await helper(ctx, dir, [`f=/vol/${MOUNT}/.write-test; : > "$f" && rm -f "$f"`], owner);
  if (probe.code !== 0) throw unusable(dir, probe.stderr.split(/\r?\n/).filter(Boolean).slice(-3));
}

/** Compose would name the missing folder only in the middle of a start. */
export function assertErasuresFolder(dir: string): void {
  if (!existsSync(dir)) throw unusable(dir, [`${dir} does not exist`]);
}

/** The exports in the folder, oldest first; none when there is no folder. */
export const exportsIn = (dir: string): readonly ErasuresExport[] =>
  existsSync(dir) ? erasuresExportsOf(readdirSync(dir)) : [];

/** Removes the exports no backup can need any more (the same age as the rows of the ledger itself). Through a helper: on Linux the files belong to the core's user. */
export async function pruneErasures(ctx: FolderContext, dir: string, now: Date): Promise<number> {
  const old = expiredExports(
    exportsIn(dir).map((file) => file.name),
    now,
    BACKUP_RETENTION_DAYS,
  );
  if (old.length === 0) return 0;
  const result = await helper(ctx, dir, [`cd /vol/${MOUNT} && rm -f -- "$@"`, 'sh', ...old]);
  if (result.code !== 0) throw new Error(`removing old exports of erasures failed: ${result.stderr.trim()}`);
  return old.length;
}
