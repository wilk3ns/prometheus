import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { assertDockerUsable } from '../docker.js';
import { SelfhostError } from '../errors.js';
import { helperArguments, runHelper } from '../helper.js';
import { IMAGE_ROLES, settingKey } from '../images.js';
import {
  INIT_STATE_FORMAT,
  parseInitState,
  serialiseInitState,
  type InitState,
  type PendingRestore,
} from '../init-state.js';
import {
  EVERY_VOLUME,
  LAYOUT,
  REPO_ROOT,
  STATE_VOLUME,
  postgresImage,
  volumeName,
  type Mode,
} from '../layout.js';
import { lastLines } from '../redact.js';
import { ERASURES_SETTING, parseSettings, writeSettings, type Settings } from '../settings.js';
import { openStack, stackOf, type OpenStack, type OpsContext } from '../stack.js';
import { pinImages } from '../start-checks.js';
import { runUp, type UpContext } from '../up.js';
import { StackVolumes } from '../volumes.js';
import {
  BUCKET_PREFIX,
  DATABASE_FILE,
  OBJECT_VOLUME,
  ROLES_FILE,
  SECRETS_FILE,
  secretArchiveVolumes,
  tableCounts,
} from './backup.js';
import {
  DecryptFailed,
  EXPORT_STALE_HOURS,
  deriveKey,
  exportRefusal,
  exportsSince,
  parseHeader,
  type BackupKey,
} from '@prometheus/erasures-export';
import { erasuresFolder, exportsIn, prepareErasuresFolder } from '../erasures-folder.js';
import { LAST_BACKUP_FILE, recordInstant } from './export-age.js';
import { confirmRestored, replayErasures } from './replay.js';
import { postRestoreChecklist, writeRestoreReport } from './restore-report.js';
import {
  BACKUP_RETENTION_DAYS,
  HEADER_FILE,
  MANIFEST_FILE,
  assertPassphrase,
  readEncrypted,
  readEncryptedText,
  verifyEncrypted,
  verifySums,
  type Manifest,
} from './format.js';

export interface RestoreOptions {
  readonly from: string;
  readonly passphrase: string;
  /** The project name typed again: a restore creates a deployment, and on the founder's own name that must be meant. */
  readonly confirm: string | undefined;
  /** The folder with the exports of the erasure record (default: the one a deployment of this name uses). It becomes the folder of the restored deployment. */
  readonly erasures?: string;
  readonly acceptMissingErasures: boolean;
  /** The newest export is older than two days: restore anyway. */
  readonly acceptStaleErasures?: boolean;
}

export type RestoreContext = OpsContext &
  Pick<UpContext, 'probePort' | 'portOwner'> & {
    /** Tests only: called after a step; a throw there stops the restore as an error would. */
    readonly afterStep?: (step: 'intent' | 'database') => Promise<void> | void;
  };

const decryptFailed = (): SelfhostError =>
  new SelfhostError(
    'BACKUP_DECRYPT_FAILED',
    'The backup could not be decrypted: the passphrase is wrong, or a file was changed.',
    'Use the passphrase the backup was written with. Nothing was changed.',
  );

/** Everything that can be checked from the folder alone, before Docker is asked anything: hashes, then decryption and authentication of EVERY file. */
export async function openBackup(
  from: string,
  passphrase: string,
): Promise<{ manifest: Manifest; key: BackupKey }> {
  const present = await verifySums(from);
  let manifest: Manifest;
  let key: BackupKey;
  try {
    const header = parseHeader(readFileSync(join(from, HEADER_FILE), 'utf8'));
    key = await deriveKey(passphrase, header);
    manifest = JSON.parse(await readEncryptedText(from, MANIFEST_FILE, key)) as Manifest;
    if (manifest.createdAt !== header.createdAt)
      throw new DecryptFailed('the header and the manifest differ');
    for (const [name, fact] of Object.entries(manifest.files)) {
      const seen = await verifyEncrypted(from, name, key);
      if (seen.sha256 !== fact.sha256 || seen.bytes !== fact.bytes) throw new DecryptFailed(name);
    }
  } catch {
    throw decryptFailed();
  }
  const expected = [HEADER_FILE, MANIFEST_FILE, ...Object.keys(manifest.files)].sort();
  if (JSON.stringify(expected) !== JSON.stringify([...present].sort()))
    throw new SelfhostError(
      'BACKUP_HASH_MISMATCH',
      'The backup folder does not hold the files its manifest names.',
      'Use another backup. Nothing was changed.',
    );
  return { manifest, key };
}

/**
 * Refuses a restore that does not know enough about who was erased; answers the instant up to which it does. By the names of the exports only, so that nothing is built first: the replay opens them, with
 * the key that comes back with the backup, and applies the same two rules.
 */
export function assertErasuresCurrent(
  newest: string | undefined,
  backupCreatedAt: string,
  now: Date,
  accepts: Pick<RestoreOptions, 'acceptMissingErasures' | 'acceptStaleErasures'>,
): string {
  const refusal = exportRefusal(newest, now);
  if (refusal === 'ERASURES_EXPORT_MISSING' && !accepts.acceptMissingErasures)
    throw new SelfhostError(
      'RESTORE_ERASURES_UNKNOWN',
      'No export of erasures newer than this backup was found, so people erased since then would come back.',
      'Point --erasures at the folder with the exports of the deployment that was backed up. Only if you know nothing was erased since the backup, add --accept-missing-erasures. Nothing was changed.',
    );
  if (refusal === 'ERASURES_EXPORT_STALE' && accepts.acceptStaleErasures !== true)
    throw new SelfhostError(
      'RESTORE_ERASURES_STALE',
      `The newest export of erasures is from ${String(newest)}, more than ${String(EXPORT_STALE_HOURS)} hours ago: erasures after it are unknown, so people erased since then would come back.`,
      'Find a newer one (on the machine that was backed up, run pnpm selfhost:backup --erasures-only). Only if nothing was erased since, add --accept-stale-erasures. Nothing was changed.',
    );
  return newest ?? backupCreatedAt;
}

const newestMigration = (): string =>
  readdirSync(join(REPO_ROOT, 'db', 'migrations'))
    .map((name) => name.split('_')[0] ?? '')
    .sort()
    .at(-1) ?? '';

export function assertUsable(manifest: Manifest, now: Date, newest: string = newestMigration()): void {
  if (manifest.format !== 1 || manifest.migration > newest)
    throw new SelfhostError(
      'BACKUP_VERSION_MISMATCH',
      'This backup was written by a newer version of the program.',
      'Update the program (git pull), then run the restore again. Nothing was changed.',
    );
  const days = (now.getTime() - Date.parse(manifest.createdAt)) / 86_400_000;
  if (!(days <= BACKUP_RETENTION_DAYS))
    throw new SelfhostError(
      'BACKUP_EXPIRED',
      `This backup is older than ${String(BACKUP_RETENTION_DAYS)} days: the record of erasures made since then may already be gone, so restoring it could bring erased people back.`,
      'Use a newer backup, and delete backups older than 30 days. Nothing was changed.',
    );
}

/** M-7: no container, and every volume of the project that exists is empty. */
async function assertTargetEmpty(ctx: OpsContext): Promise<ReadonlySet<string>> {
  const containers = await ctx.docker.run([
    'ps',
    '-a',
    '--filter',
    `label=com.docker.compose.project=${ctx.project}`,
    '-q',
  ]);
  const all = await ctx.docker.run(['volume', 'ls', '--format', '{{.Name}}']);
  if (containers.code !== 0 || all.code !== 0) throw new Error('docker could not list the project');
  const names = new Set(all.stdout.split(/\r?\n/));
  const existing = EVERY_VOLUME.filter((volume) => names.has(volumeName(ctx.project, volume)));
  const full: string[] = [];
  if (existing.length > 0) {
    const listed = await runHelper(ctx.docker, {
      project: ctx.project,
      image: postgresImage(),
      entrypoint: 'sh',
      args: ['-c', 'for v in /vol/*; do [ -z "$(ls -A "$v")" ] || basename "$v"; done'],
      mounts: existing.map((volume) => ({ volume, readOnly: true })),
      writes: false,
    });
    if (listed.code !== 0) throw new Error(`looking into the volumes failed: ${listed.stderr.trim()}`);
    full.push(...listed.stdout.split(/\r?\n/).filter(Boolean));
  }
  if (full.length > 0 || containers.stdout.trim() !== '')
    throw new SelfhostError(
      'RESTORE_TARGET_NOT_EMPTY',
      `${ctx.project} already holds a deployment, and a restore never writes over one.`,
      `Nothing was changed. To replace it, first erase it: pnpm selfhost:down --purge-data --confirm ${ctx.project}`,
      full.map((volume) => `volume ${volume} is not empty`),
    );
  return new Set(existing);
}

async function extract(
  ctx: OpsContext,
  from: string,
  name: string,
  key: BackupKey,
  volume: readonly string[],
  into: string,
  tarOptions: readonly string[] = [],
): Promise<void> {
  const result = await ctx.docker.pipe(
    helperArguments({
      project: ctx.project,
      image: postgresImage(),
      entrypoint: 'sh',
      args: ['-c', `exec tar -C ${into} --numeric-owner -xpf - "$@"`, 'sh', ...tarOptions],
      mounts: volume.map((v) => ({ volume: v, readOnly: false })),
      writes: true,
    }),
    { input: readEncrypted(from, name, key) },
  );
  if (result.code !== 0)
    throw new SelfhostError(
      'RESTORE_FAILED',
      `Unpacking ${name} failed.`,
      'Read the lines below.',
      lastLines(result.stderr, 6),
    );
}

/** The object store's volume root belongs to the store's user; an empty new volume belongs to root. */
async function ownObjectVolume(ctx: OpsContext): Promise<void> {
  const owner = LAYOUT.table.find((row) => row.service === 'minio');
  if (owner === undefined) throw new Error('the service table has no object store');
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', `chown ${String(owner.uid)}:${String(owner.gid)} /vol/${OBJECT_VOLUME}`],
    mounts: [{ volume: OBJECT_VOLUME, readOnly: false }],
    writes: true,
  });
  if (result.code !== 0) throw new Error(`preparing ${OBJECT_VOLUME} failed: ${result.stderr.trim()}`);
}

/** The name the record of the source is unpacked under: it never replaces this deployment's own record, which says a restore is under way. */
const SOURCE_RECORD = 'restore-source.json';

/** The secrets archive holds the record of the source; `tar` writes it under another name. */
async function extractSecrets(
  ctx: OpsContext,
  from: string,
  key: BackupKey,
  volume: readonly string[],
): Promise<void> {
  await extract(ctx, from, SECRETS_FILE, key, volume, '/vol', [
    `--transform=s,^${STATE_VOLUME}/init[.]json$,${STATE_VOLUME}/${SOURCE_RECORD},`,
  ]);
}

/** This deployment's record while nothing of the backup is on it yet: what it will be, and that it is being restored. */
function restoringState(
  project: string,
  manifest: Manifest,
  settings: Settings,
  restore: PendingRestore,
): InitState {
  const mode = manifest.mode as Mode;
  return {
    format: INIT_STATE_FORMAT,
    generation: manifest.generation,
    status: 'complete',
    project,
    mode,
    edgeMode: settings.require('EDGE_MODE') as InitState['edgeMode'],
    domain: manifest.domain,
    createdAt: restore.startedAt,
    completedAt: null,
    volumes: LAYOUT.volumesFor(mode),
    settingsVersion: 0,
    files: {},
    erasuresExportDir: settings.require(ERASURES_SETTING),
    restore,
  };
}

/** The record of the source, as the record of this deployment: its project name, its folder for the erasure exports, no unfinished change, and still under restore. */
async function adoptState(
  ctx: OpsContext,
  volumes: StackVolumes,
  erasuresExportDir: string,
  restore: PendingRestore,
): Promise<InitState> {
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', `cat /vol/${STATE_VOLUME}/${SOURCE_RECORD} && rm -f /vol/${STATE_VOLUME}/${SOURCE_RECORD}`],
    mounts: [{ volume: STATE_VOLUME, readOnly: false }],
    writes: true,
  });
  const state = parseInitState(result.stdout);
  if (state === undefined || state.status !== 'complete')
    throw new SelfhostError(
      'RESTORE_FAILED',
      'The backup holds no complete deployment record.',
      'Use another backup.',
    );
  const { rotation: _unfinished, ...rest } = state;
  const adopted: InitState = { ...rest, project: ctx.project, erasuresExportDir, restore };
  await volumes.writeState(adopted);
  return parseInitState(serialiseInitState(adopted)) ?? adopted;
}

/** Roles (no passwords: `migrate` sets them from the restored files), then the database, replaced whole so its own grants and settings come back. */
async function restoreDatabase(
  ctx: OpsContext,
  stack: OpenStack,
  from: string,
  key: BackupKey,
): Promise<void> {
  // the new cluster already has its administrator (and whatever its image creates): those are not created again, and the administrator is left as the new cluster made it
  const existing = new Set(await stack.psql('SELECT rolname FROM pg_roles;'));
  const roles = (await readEncryptedText(from, ROLES_FILE, key))
    .split('\n')
    .filter((line) => {
      const [, verb, role] = /^(CREATE|ALTER) ROLE "?([^\s";]+)/.exec(line) ?? [];
      return role === undefined || (role !== 'postgres' && !(verb === 'CREATE' && existing.has(role)));
    })
    .join('\n');
  await stack.compose(
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    roles,
  );
  const id = (await stack.compose(['ps', '-q', 'postgres'])).stdout.trim();
  const result = await ctx.docker.pipe(
    [
      'exec',
      '-i',
      id,
      'pg_restore',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '--clean',
      '--if-exists',
      '--create',
      '--exit-on-error',
    ],
    { input: readEncrypted(from, DATABASE_FILE, key) },
  );
  if (result.code !== 0)
    throw new SelfhostError(
      'RESTORE_FAILED',
      'The database could not be restored.',
      'Read the lines below.',
      lastLines(result.stderr, 8),
    );
}

export function countDifferences(
  expected: Readonly<Record<string, number>>,
  seen: Readonly<Record<string, number>>,
): string[] {
  return [...new Set([...Object.keys(expected), ...Object.keys(seen)])]
    .filter((table) => expected[table] !== seen[table])
    .map((table) => `${table}: ${String(expected[table])} in the backup, ${String(seen[table])} restored`);
}

export async function runRestore(ctx: RestoreContext, options: RestoreOptions): Promise<void> {
  // before anything is read or asked: the name of the deployment that is about to be created, typed again
  if (options.confirm !== ctx.project)
    throw new SelfhostError(
      'RESTORE_NOT_CONFIRMED',
      `A restore needs the project name typed exactly: ${ctx.project}.`,
      `Nothing was changed. Run pnpm selfhost:restore --from <folder> --passphrase-file <file> --confirm ${ctx.project}`,
    );
  assertPassphrase(options.passphrase);
  const now = ctx.now ?? ((): Date => new Date());
  const { manifest, key } = await openBackup(options.from, options.passphrase);
  assertUsable(manifest, now());
  const erasuresDir = erasuresFolder(options.erasures ?? ctx.paths.erasures);
  const knownUntil = assertErasuresCurrent(
    exportsSince(exportsIn(erasuresDir), manifest.createdAt).at(-1)?.createdAt,
    manifest.createdAt,
    now(),
    options,
  );
  ctx.say(`Erasures made after ${knownUntil} are unknown to this restore.`);
  await assertDockerUsable(ctx.docker);
  const existed = await assertTargetEmpty(ctx);
  await prepareErasuresFolder(ctx, erasuresDir);

  const mode = manifest.mode as Mode;
  const settings = parseSettings(manifest.settings);
  // the images are built or found under THIS project's name; the source's pins mean nothing here
  const kept = parseSettings('');
  for (const [name, value] of settings.entries())
    if (!IMAGE_ROLES.some((role) => settingKey(role) === name)) kept.set(name, value);
  kept.set(ERASURES_SETTING, erasuresDir);
  writeSettings(ctx.paths.settings, kept);
  const volumes = new StackVolumes(ctx.docker, ctx.project, postgresImage());
  let stack: OpenStack | undefined;
  try {
    // only what is outdated is built: an image of an older program would be refused at the start, after all the work
    await pinImages(ctx, kept, true);

    for (const volume of LAYOUT.volumesFor(mode)) if (!existed.has(volume)) await volumes.create(volume);
    // the intent, BEFORE anything is restored: whatever stops this run, nothing starts what it leaves behind
    const restore: PendingRestore = { startedAt: now().toISOString(), backupCreatedAt: manifest.createdAt };
    await volumes.writeState(restoringState(ctx.project, manifest, kept, restore));
    await ctx.afterStep?.('intent');

    ctx.say('Restoring secrets, certificates and stored files...');
    await extractSecrets(ctx, options.from, key, secretArchiveVolumes(mode));
    const state = await adoptState(ctx, volumes, erasuresDir, restore);
    for (const name of Object.keys(manifest.files).filter((n) => n.startsWith(BUCKET_PREFIX)))
      await extract(ctx, options.from, name, key, [OBJECT_VOLUME], `/vol/${OBJECT_VOLUME}`);
    await ownObjectVolume(ctx);

    ctx.say('Restoring the database...');
    stack = stackOf(ctx, kept, state, volumes);
    await stack.compose(['up', '-d', '--wait', '--no-deps', 'postgres']);
    await restoreDatabase(ctx, stack, options.from, key);
    ctx.say('The database is restored; the erasures are applied next.');
    await ctx.afterStep?.('database');
    const differences = countDifferences(manifest.counts, await tableCounts(stack));
    if (differences.length > 0)
      throw new SelfhostError(
        'RESTORE_FAILED',
        'The restored database does not have the rows the backup counted.',
        'Use another backup.',
        differences,
      );
    await stack.compose(['run', '--rm', '--no-deps', 'migrate']);
    const replayed = await replayErasures(stack, manifest.createdAt, {
      missing: options.acceptMissingErasures,
      stale: options.acceptStaleErasures === true,
    });
    ctx.say(
      `Erasures applied from ${String(replayed.exports)} newer export(s): ${String(replayed.accounts)} account(s), ${String(replayed.documents)} document(s), ${String(replayed.requestsWaiting)} request(s) still waiting. Compliance records verified.`,
    );
    for (const account of replayed.requestsToCheck)
      ctx.say(
        `Check in the back office: account ${account} asked for erasure before the backup, and the newest export does not say so. It will be erased when its time is up.`,
      );
    for (const { account, warnings } of replayed.paymentWarnings)
      ctx.say(
        `Check in the back office: erased account ${account} had ${warnings.join(', ')} in the restored data.`,
      );
    const report = writeRestoreReport(ctx.paths, {
      restoredAt: now(),
      backupCreatedAt: manifest.createdAt,
      erasuresKnownUntil: knownUntil,
      replayed,
      mode,
    });
    ctx.say(`Restore report written: ${report}`);
    // a rehearsal sends and charges nothing, so nobody has to read the list before it runs; a live core refuses to start until somebody says they did
    if (mode === 'rehearsal') await confirmRestored(stack);
    // only now is the deployment one that may be started
    const { restore: _finished, ...usable } = state;
    await volumes.writeState(usable);
  } catch (error) {
    // the target was empty when this run began (the volumes that were there already were looked into): every one of them is removed, whoever made it, so nothing of the backup stays and the restore can
    // simply be run again. The exports are not on a volume and stay.
    if (stack !== undefined) await stack.compose(['down', '--timeout', '30']).catch(() => undefined);
    const present = await volumes.existing();
    await volumes.remove(LAYOUT.volumesFor(mode).filter((v) => present.has(v)));
    rmSync(ctx.paths.settings, { force: true });
    throw error;
  }
  ctx.say('Do this now:');
  for (const line of postRestoreChecklist(mode)) ctx.say(`  - ${line}`);
  // a restored deployment has a backup somewhere: a purge asks for its record of erasures, as on the machine it came from. Outside the `try`: the restore is complete, a host file that cannot be written must
  // not undo it
  recordInstant(ctx.paths, LAST_BACKUP_FILE, new Date(manifest.createdAt));
  // in a live deployment nothing runs until the operator has read the list and said so (`confirmRestore`)
  if (mode === 'live') return;
  await runUp(ctx, { build: false, acceptLowMemory: false, waitTimeoutSeconds: 600 });
}

/** `selfhost:restore --confirm <project>` without a backup: the operator has done the list of a live restore, so the application may start. */
export async function confirmRestore(ctx: OpsContext, confirm: string): Promise<void> {
  if (confirm !== ctx.project)
    throw new SelfhostError(
      'RESTORE_NOT_CONFIRMED',
      `Confirming a restore needs the project name typed exactly: ${ctx.project}.`,
      'Nothing was changed.',
    );
  await assertDockerUsable(ctx.docker);
  const stack = await openStack(ctx);
  const wasUp = (await stack.running()).includes('postgres');
  if (!wasUp) await stack.compose(['up', '-d', '--wait', '--no-deps', 'postgres']);
  try {
    if (!(await confirmRestored(stack)))
      throw new SelfhostError(
        'RESTORE_NOTHING_TO_CONFIRM',
        `No restore of ${ctx.project} is waiting for a confirmation.`,
        'To bring a backup back, add --from <folder> --passphrase-file <file>. Nothing was changed.',
      );
  } finally {
    if (!wasUp) await stack.compose(['rm', '-s', '-f', 'postgres']);
  }
  ctx.say('The restore is confirmed. Start the application with: pnpm selfhost:up');
}
