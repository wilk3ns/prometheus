import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertDockerUsable } from '../docker.js';
import { SelfhostError } from '../errors.js';
import { helperArguments, runHelper } from '../helper.js';
import { IMAGE_ROLES, settingKey } from '../images.js';
import { LAYOUT, postgresImage, type Mode } from '../layout.js';
import { lastLines } from '../redact.js';
import { WRITERS, openStack, type OpenStack, type OpsContext } from '../stack.js';
import { assertFilesIntact } from '../up.js';
import { deriveKey, newHeader, serialiseHeader, type BackupKey } from './crypto.js';
import { readLedger, writeErasuresFile } from './erasures.js';
import { BACKUP_MARKER } from './marker.js';
import { LAST_BACKUP_FILE, LAST_EXPORT_FILE, recordInstant } from './export-age.js';
import {
  HEADER_FILE,
  MANIFEST_FILE,
  assertOutsideProgram,
  assertPassphrase,
  timestampName,
  writeEncrypted,
  writeEncryptedText,
  writeSums,
  type FileFact,
  type Manifest,
} from './format.js';

export const DATABASE_FILE = 'pg.dump.enc';
export const ROLES_FILE = 'roles.sql.enc';
export const SECRETS_FILE = 'secrets.tar.enc';
export const BUCKET_PREFIX = 'buckets/';
export const OBJECT_VOLUME = 'minio_data';

/**
 * What the secrets archive holds: every secret volume, the public certificates, the init record (with the authorities' private keys) and Caddy's own state. Derived from the service table: a cache
 * (`clamav_db`) and the database and object volumes (they have their own files) are not in it; Valkey is in memory and has no volume.
 */
export function secretArchiveVolumes(mode: Mode): string[] {
  const data = new Set(LAYOUT.ofKind('data'));
  const caches = new Set(LAYOUT.ofKind('cache'));
  return LAYOUT.volumesFor(mode).filter((volume) => !data.has(volume) && !caches.has(volume));
}

export const COUNTS_SQL = `SELECT n.nspname || '.' || c.relname, (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1;`;

export async function tableCounts(stack: Pick<OpenStack, 'psql'>): Promise<Record<string, number>> {
  const rows = await stack.psql(COUNTS_SQL);
  return Object.fromEntries(
    rows.map((line): [string, number] => {
      const [table = '', count = '0'] = line.split('|');
      return [table, Number(count)];
    }),
  );
}

/** `tar` of parts of volumes to the encrypted file, read-only mounts, numeric owners; nothing plain reaches the disk. */
async function archive(
  ctx: OpsContext,
  dir: string,
  name: string,
  key: BackupKey,
  volumes: readonly string[],
  tarArgs: readonly string[],
): Promise<FileFact> {
  return writeEncrypted(dir, name, key, async (sink) => {
    const result = await ctx.docker.pipe(
      helperArguments({
        project: ctx.project,
        image: postgresImage(),
        entrypoint: 'sh',
        args: ['-c', 'exec tar --numeric-owner -cf - "$@"', 'sh', ...tarArgs],
        mounts: volumes.map((volume) => ({ volume, readOnly: true })),
        writes: false,
      }),
      { output: sink },
    );
    if (result.code !== 0)
      throw new SelfhostError(
        'BACKUP_FAILED',
        `Archiving ${name} failed.`,
        'Read the lines below and try again.',
        lastLines(result.stderr, 6),
      );
  });
}

async function topDirectories(ctx: OpsContext): Promise<string[]> {
  const result = await runHelper(ctx.docker, {
    project: ctx.project,
    image: postgresImage(),
    entrypoint: 'sh',
    args: ['-c', `cd /vol/${OBJECT_VOLUME} && find . -mindepth 1 -maxdepth 1 | sed 's#^\\./##' | sort`],
    mounts: [{ volume: OBJECT_VOLUME, readOnly: true }],
    writes: false,
  });
  if (result.code !== 0) throw new Error(`listing the object store failed: ${result.stderr.trim()}`);
  return result.stdout.split(/\r?\n/).filter((line) => line !== '');
}

/** A compose command that streams its standard output into the encrypted file. */
async function dump(
  ctx: OpsContext,
  stack: OpenStack,
  dir: string,
  name: string,
  key: BackupKey,
  command: readonly string[],
): Promise<FileFact> {
  const id = (await stack.compose(['ps', '-q', 'postgres'])).stdout.trim();
  return writeEncrypted(dir, name, key, async (sink) => {
    const result = await ctx.docker.pipe(['exec', '-i', id, ...command], { output: sink });
    if (result.code !== 0)
      throw new SelfhostError(
        'BACKUP_FAILED',
        `The database export ${name} failed.`,
        'Read the lines below and try again.',
        lastLines(result.stderr, 6),
      );
  });
}

/**
 * Stops what writes, keeps the database up for the export, and starts again exactly what it stopped, whatever happens in between: `compose start` changes no definition and no image, so a backup
 * never becomes a second way to deploy. Downtime is stated: the site answers nothing while this runs.
 */
async function quiesced<T>(ctx: OpsContext, stack: OpenStack, work: () => Promise<T>): Promise<T> {
  const before = await stack.running();
  const writers = WRITERS.filter((service) => before.includes(service));
  // the object store is stopped too, after the database export
  const stopped = [...writers, ...(before.includes('minio') ? ['minio'] : [])];
  if (!before.includes('postgres')) await stack.compose(['up', '-d', '--wait', '--no-deps', 'postgres']);
  const marker = join(ctx.paths.generated, BACKUP_MARKER);
  try {
    if (writers.length > 0) {
      ctx.say(
        'Stopping the application while the copy is taken (the site does not answer until it is done)...',
      );
      writeFileSync(marker, `${JSON.stringify({ stopped })}\n`);
      await stack.compose(['stop', ...writers]);
    }
    return await work();
  } finally {
    if (stopped.length > 0) {
      await stack.compose(['start', '--wait', '--wait-timeout', '300', ...stopped]);
      ctx.say('The application is running again.');
    }
    if (!before.includes('postgres')) await stack.compose(['rm', '-s', '-f', 'postgres']);
    rmSync(marker, { force: true });
  }
}

export interface BackupOptions {
  readonly out: string;
  readonly passphrase: string;
}

export async function runBackup(ctx: OpsContext, options: BackupOptions): Promise<string> {
  assertPassphrase(options.passphrase);
  assertOutsideProgram(options.out);
  await assertDockerUsable(ctx.docker);
  const now = (ctx.now ?? ((): Date => new Date()))();
  const stack = await openStack(ctx);
  const { state, settings } = stack;
  if (state.rotation !== undefined)
    throw new SelfhostError(
      'ROTATION_INTERRUPTED',
      'A secret change is not finished.',
      'Run pnpm selfhost:secret resume first.',
    );
  // a tampered deployment is not copied as if it were a good one
  assertFilesIntact(state, await stack.volumes.inspect(LAYOUT.manifest), now.getTime(), ctx.say);

  const final = join(options.out, timestampName(now));
  const dir = `${final}.partial`;
  mkdirSync(options.out, { recursive: true });
  mkdirSync(dir);
  try {
    const header = newHeader('backup', now);
    const key = await deriveKey(options.passphrase, header);
    writeFileSync(join(dir, HEADER_FILE), serialiseHeader(header));
    const files: Record<string, FileFact> = {};
    let counts: Record<string, number> = {};
    let migration = '';
    await quiesced(ctx, stack, async () => {
      await readLedger(stack); // the purge of rows no backup can need, before the copy
      counts = await tableCounts(stack);
      migration = (await stack.psql('SELECT max(version) FROM public.schema_migrations;'))[0] ?? '';
      files[DATABASE_FILE] = await dump(ctx, stack, dir, DATABASE_FILE, key, [
        'pg_dump',
        '-U',
        'postgres',
        '-d',
        'prometheus',
        '-Fc',
      ]);
      files[ROLES_FILE] = await dump(ctx, stack, dir, ROLES_FILE, key, [
        'pg_dumpall',
        '-U',
        'postgres',
        '--roles-only',
        '--no-role-passwords',
      ]);
      await stack.compose(['stop', 'minio']);
      for (const directory of await topDirectories(ctx)) {
        const name = `${BUCKET_PREFIX}${directory}.tar.enc`;
        files[name] = await archive(
          ctx,
          dir,
          name,
          key,
          [OBJECT_VOLUME],
          ['-C', `/vol/${OBJECT_VOLUME}`, '--', directory],
        );
      }
      const volumes = secretArchiveVolumes(state.mode);
      files[SECRETS_FILE] = await archive(ctx, dir, SECRETS_FILE, key, volumes, [
        '-C',
        '/vol',
        '--exclude=.tmp-*',
        '--exclude=init_state/rotation',
        '--',
        ...volumes,
      ]);
    });
    const manifest: Manifest = {
      format: 1,
      createdAt: header.createdAt,
      project: ctx.project,
      mode: state.mode,
      domain: state.domain,
      generation: state.generation,
      migration,
      images: Object.fromEntries(IMAGE_ROLES.map((role) => [role, settings.get(settingKey(role)) ?? ''])),
      counts,
      settings: settings.render(),
      files,
    };
    await writeEncryptedText(dir, MANIFEST_FILE, key, JSON.stringify(manifest));
    await writeSums(dir);
    renameSync(dir, final);
  } catch (error) {
    // only the folder this run made
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  recordInstant(ctx.paths, LAST_BACKUP_FILE, now);
  ctx.say(`Backup written: ${final}`);
  ctx.say(
    `Keep it for ${'30'} days at most, and keep the passphrase somewhere else: without it the backup cannot be read.`,
  );
  return final;
}

/** The daily export. Works with the stack running or stopped; nothing is stopped. */
export async function runErasuresExport(ctx: OpsContext, options: BackupOptions): Promise<string> {
  assertPassphrase(options.passphrase);
  assertOutsideProgram(options.out);
  await assertDockerUsable(ctx.docker);
  const stack = await openStack(ctx);
  const wasUp = (await stack.running()).includes('postgres');
  if (!wasUp) await stack.compose(['up', '-d', '--wait', '--no-deps', 'postgres']);
  try {
    const rows = await readLedger(stack);
    const at = (ctx.now ?? ((): Date => new Date()))();
    const path = await writeErasuresFile(options.out, options.passphrase, rows, at);
    recordInstant(ctx.paths, LAST_EXPORT_FILE, at);
    ctx.say(`Erasures written: ${path} (${String(rows.length)} on record).`);
    return path;
  } finally {
    if (!wasUp) await stack.compose(['rm', '-s', '-f', 'postgres']);
  }
}
