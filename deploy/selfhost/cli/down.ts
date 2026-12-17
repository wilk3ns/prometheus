import { rmSync } from 'node:fs';
import { composeRunOptions } from './compose.js';
import { assertDockerUsable, type Docker } from './docker.js';
import { SelfhostError } from './errors.js';
import { EVERY_VOLUME, composeHead, postgresImage, type Mode, type Paths } from './layout.js';
import { readSettings } from './settings.js';
import { purgeTrustNote } from './trust.js';
import { StackVolumes } from './volumes.js';

export interface DownContext {
  readonly docker: Docker;
  readonly project: string;
  readonly paths: Paths;
  readonly say: (line: string) => void;
}

export interface DownOptions {
  readonly purgeData: boolean;
  /** What the founder typed (flag value or prompt answer). */
  readonly confirm: string | undefined;
}

/** The project's containers (running or not), by Compose's own label: nothing is addressed by name. */
async function projectContainers(docker: Docker, project: string): Promise<string[]> {
  const result = await docker.run([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '-q',
  ]);
  return result.stdout.split(/\r?\n/).filter((id) => id.trim() !== '');
}

/**
 * `down` stops and removes the containers and the networks and KEEPS every volume. With `--purge-data` AND the typed project name it also removes every volume of the deployment as ONE set
 * (Postgres, MinIO, Valkey, the secrets, the certificates, the init record): a deployment's data never survives without the secrets that open it, or the other way round, and a new mode needs a new,
 * empty deployment. The confirmation is checked BEFORE anything is stopped.
 */
export async function runDown(ctx: DownContext, options: DownOptions): Promise<void> {
  if (options.purgeData && options.confirm !== ctx.project)
    throw new SelfhostError(
      'PURGE_NOT_CONFIRMED',
      `Removing the data needs the project name typed exactly: ${ctx.project}.`,
      `Nothing was stopped or removed. To really erase everything, run pnpm selfhost:down --purge-data --confirm ${ctx.project}`,
    );
  await assertDockerUsable(ctx.docker);
  const containers = await projectContainers(ctx.docker, ctx.project);
  if (containers.length === 0) ctx.say(`Nothing of ${ctx.project} is running.`);
  else {
    const settings = readSettings(ctx.paths.settings);
    if (settings === undefined)
      throw new SelfhostError(
        'SELFHOST_NOT_INITIALISED',
        'Containers of this deployment exist, but its settings file is gone, so they cannot be stopped cleanly.',
        'Run pnpm selfhost:init to write the settings again, then pnpm selfhost:down.',
      );
    const mode = (settings.get('SELFHOST_MODE') ?? 'rehearsal') as Mode;
    ctx.say(`Stopping ${ctx.project}...`);
    const result = await ctx.docker.run(
      [...composeHead(ctx.project, mode, ctx.paths.settings), 'down', '--timeout', '60'],
      composeRunOptions(mode, settings),
    );
    if (result.code !== 0)
      throw new Error(
        `docker compose down failed: ${result.stderr.trim().split(/\r?\n/).slice(-3).join(' / ')}`,
      );
    ctx.say(`Stopped. Your data is kept (${ctx.project}'s volumes are untouched).`);
  }
  if (!options.purgeData) return;

  const volumes = new StackVolumes(ctx.docker, ctx.project, postgresImage());
  const present = await volumes.existing();
  const doomed = EVERY_VOLUME.filter((volume) => present.has(volume));
  // asked BEFORE the volumes go: the certificate authority is on one of them
  const trustNote = await purgeTrustNote(ctx);
  await volumes.remove(doomed);
  rmSync(ctx.paths.settings, { force: true });
  rmSync(ctx.paths.edgeCaCopy, { force: true });
  ctx.say(
    `Erased: ${String(doomed.length)} volumes (database, files, secrets, certificates) and the settings file. Run pnpm selfhost:init to start a new deployment.`,
  );
  for (const line of trustNote) ctx.say(line);
}
