// What a restore leaves on this computer when it ends well or badly, with a fake Docker; the real restore runs in `backup-restore.docker.test.ts`.
//   T8 P17.0 (ARCHITECT-R2-C2 N-2)  the last host file is written after the restore is complete, so failing to write it does not remove what was restored
//   T8 P17.3  a failed restore leaves no volume of the deployment, not even an empty one that was there before; the folder of the erasure exports; the confirmation of a live restore
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_FILE, ROLES_FILE, SECRETS_FILE } from '../cli/backup/backup.js';
import { deriveKey, erasuresFileName, newHeader, serialiseHeader } from '@prometheus/erasures-export';
import { LAST_BACKUP_FILE, readInstant } from '../cli/backup/export-age.js';
import {
  HEADER_FILE,
  MANIFEST_FILE,
  writeEncryptedText,
  writeSums,
  type FileFact,
  type Manifest,
} from '../cli/backup/format.js';
import {
  confirmRestore,
  runRestore,
  type RestoreContext,
  type RestoreOptions,
} from '../cli/backup/restore.js';
import { INIT_STATE_FORMAT, parseInitState, serialiseInitState, type InitState } from '../cli/init-state.js';
import { pathsFor, volumeName, volumesFor } from '../cli/layout.js';
import { ERASURES_SETTING, readSettings } from '../cli/settings.js';
import { dockerRunning, FakeDocker, when, type Responder } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-restore-host-file-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const PROJECT = 'prometheus-probe-p170-unit';
const PASSPHRASE = 'correct horse battery staple';
const CREATED = new Date('2026-12-24T03:00:00.000Z');
const from = join(work, 'backups', '20261224T030000Z');

/** The record of the source, as the secrets archive carries it. A live one: a live restore ends with the checklist and starts nothing. */
const SOURCE: InitState = {
  format: INIT_STATE_FORMAT,
  generation: 'g1',
  status: 'complete',
  project: 'prometheus-selfhost',
  mode: 'live',
  edgeMode: 'acme',
  domain: 'example.com',
  createdAt: '2026-12-16T00:00:00.000Z',
  completedAt: '2026-12-16T00:01:00.000Z',
  volumes: volumesFor('live'),
  settingsVersion: 0,
  files: {},
};

beforeAll(async () => {
  mkdirSync(from, { recursive: true });
  const header = newHeader('backup', CREATED);
  const key = await deriveKey(PASSPHRASE, header);
  writeFileSync(join(from, HEADER_FILE), serialiseHeader(header));
  const files: Record<string, FileFact> = {};
  for (const name of [DATABASE_FILE, ROLES_FILE, SECRETS_FILE])
    files[name] = await writeEncryptedText(from, name, key, '');
  const manifest: Manifest = {
    format: 1,
    createdAt: header.createdAt,
    project: SOURCE.project,
    mode: SOURCE.mode,
    domain: SOURCE.domain,
    generation: SOURCE.generation,
    migration: '0',
    images: {},
    counts: {},
    settings: `SELFHOST_MODE=live\nPUBLIC_BASE_DOMAIN=${SOURCE.domain}\nEDGE_MODE=${SOURCE.edgeMode}\n`,
    files,
  };
  await writeEncryptedText(from, MANIFEST_FILE, key, JSON.stringify(manifest));
  await writeSums(from);
}, 60_000);

function scenario(name: string, responders: readonly Responder[] = [], existing: readonly string[] = []) {
  const paths = pathsFor(PROJECT, join(work, name));
  mkdirSync(paths.generated, { recursive: true });
  const erasures = join(work, name, 'exports');
  const said: string[] = [];
  const made = new Set<string>(existing.map((volume) => volumeName(PROJECT, volume)));
  let record = '';
  const docker = new FakeDocker([
    dockerRunning,
    ...responders,
    // the record of the deployment: what was written last
    (args, options) => {
      const line = args.join(' ');
      if (args[0] === 'run' && line.includes('mv -f /vol/init_state/.tmp-init'))
        record = options?.input ?? '';
      return args[0] === 'run' && line.includes('cat /vol/init_state/init.json')
        ? { stdout: record }
        : undefined;
    },
    // the volumes of the target: those that were there, then also those the restore made
    (args) => {
      if (args[0] !== 'volume') return undefined;
      if (args[1] === 'create') made.add(args.at(-1) ?? '');
      return args[1] === 'ls' ? { stdout: `${[...made].join('\n')}\n` } : undefined;
    },
    (args) =>
      args[0] === 'run' && args.join(' ').includes('restore-source.json && rm -f')
        ? { stdout: serialiseInitState(SOURCE) }
        : undefined,
    when(['image', 'inspect'], { stdout: `sha256:${'a'.repeat(64)}\n` }),
    (args) => (args.includes('dist-prod/prod-restore-replay.js') ? { stdout: '{"done":true}\n' } : undefined),
  ]);
  const ctx: RestoreContext = {
    docker,
    project: PROJECT,
    paths,
    say: (line) => said.push(line),
    now: () => new Date('2026-12-25T00:00:00.000Z'),
    probePort: () => Promise.resolve(true),
    portOwner: () => Promise.resolve(undefined),
  };
  const restore = (options: Partial<RestoreOptions> = {}): Promise<void> =>
    runRestore(ctx, {
      from,
      passphrase: PASSPHRASE,
      confirm: PROJECT,
      erasures,
      acceptMissingErasures: true,
      ...options,
    });
  return { docker, ctx, paths, erasures, said, restore, recorded: () => parseInitState(record) };
}

describe('[T8 P17.0][N-2] a restore that is complete stays, whatever happens to the host file that notes the backup', () => {
  it('the file cannot be written: the error is raised, no volume is removed, the settings stay and the checklist was said', async () => {
    const { docker, paths, said, restore } = scenario('blocked');
    // a folder where the file belongs: every write to it fails
    mkdirSync(join(paths.generated, LAST_BACKUP_FILE));
    await expect(restore()).rejects.toThrow(/EISDIR|EPERM|EACCES/);
    expect(docker.called('volume', 'create')).toBe(true);
    expect(docker.called('volume', 'rm')).toBe(false);
    expect(existsSync(paths.settings)).toBe(true);
    expect(said).toContain('Do this now:');
  });

  it('the ordinary restore notes the instant of the backup', async () => {
    const { paths, restore } = scenario('ordinary');
    await restore();
    expect(readInstant(paths, LAST_BACKUP_FILE)).toBe(CREATED.toISOString());
  });

  it('CONTROL: a restore that fails BEFORE it is complete is still undone', async () => {
    const { docker, paths, restore } = scenario('failed', [
      (args) => (args.includes('pg_restore') ? { code: 1, stderr: 'broken' } : undefined),
    ]);
    await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
    expect(docker.called('volume', 'rm')).toBe(true);
    expect(existsSync(paths.settings)).toBe(false);
  });
});

describe('[T8 P17.3] what a restore leaves behind', () => {
  const broken: Responder = (args) =>
    args.includes('pg_restore') ? { code: 1, stderr: 'broken' } : undefined;

  it('a failed restore removes every volume of the deployment, also the empty ones that were there before it', async () => {
    const existing = ['pg_data', 'secrets_core'];
    const { docker, restore } = scenario('failed-existing', [broken], existing);
    await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
    const removed = docker.calls.find(({ args }) => args[0] === 'volume' && args[1] === 'rm')?.args ?? [];
    expect([...removed].slice(2).sort()).toEqual(
      volumesFor('live')
        .map((volume) => volumeName(PROJECT, volume))
        .sort(),
    );
    // it did not make them: only what was missing was created
    const created = docker.calls.filter(({ args }) => args[0] === 'volume' && args[1] === 'create');
    expect(created.map(({ args }) => args.at(-1))).not.toContain(volumeName(PROJECT, 'pg_data'));
    expect(created).toHaveLength(volumesFor('live').length - existing.length);
  });

  it('CONTROL: a target that is not empty is refused, and nothing of it is removed', async () => {
    const { docker, restore } = scenario(
      'not-empty',
      [(args) => (args.join(' ').includes('for v in /vol/*') ? { stdout: 'pg_data\n' } : undefined)],
      ['pg_data'],
    );
    await expect(restore()).rejects.toMatchObject({ code: 'RESTORE_TARGET_NOT_EMPTY' });
    expect(docker.called('volume', 'rm')).toBe(false);
  });

  it('the folder of the exports becomes the folder of the restored deployment, in its settings and its record', async () => {
    const { paths, erasures, recorded, restore } = scenario('folder');
    await restore();
    const dir = erasures.replaceAll('\\', '/');
    expect(readSettings(paths.settings)?.get(ERASURES_SETTING)).toBe(dir);
    expect(recorded()?.erasuresExportDir).toBe(dir);
    expect(recorded()?.restore).toBeUndefined();
  });

  it('is refused before Docker is asked anything when no export is newer than the backup (CONTROL: with one it goes on)', async () => {
    const { docker, erasures, restore } = scenario('exports');
    mkdirSync(erasures, { recursive: true });
    writeFileSync(join(erasures, erasuresFileName(new Date('2026-12-24T02:00:00Z'))), 'older');
    await expect(restore({ acceptMissingErasures: false })).rejects.toMatchObject({
      code: 'RESTORE_ERASURES_UNKNOWN',
    });
    expect(docker.calls).toEqual([]);
    writeFileSync(join(erasures, erasuresFileName(new Date('2026-12-24T20:00:00Z'))), 'newer');
    await restore({ acceptMissingErasures: false });
    expect(docker.called('volume', 'rm')).toBe(false);
  });
});

describe('[T8 P17.3] a live restore waits for a person', () => {
  const confirms = (docker: FakeDocker): number =>
    docker.calls.filter(({ options }) => options?.input?.includes('SET confirmed_at') === true).length;
  const waiting: Responder = (_args, options) =>
    options?.input?.includes('SET confirmed_at') === true
      ? { stdout: '2026-12-24 03:00:00+00\n' }
      : undefined;

  it('the restore itself does not confirm; the operator does, by the name of the deployment', async () => {
    const { docker, ctx, said, restore } = scenario('confirm', [waiting]);
    await restore();
    expect(confirms(docker)).toBe(0);
    expect(said.join('\n')).toContain('pnpm selfhost:restore --confirm');
    await expect(confirmRestore(ctx, 'prometheus-selfhost')).rejects.toMatchObject({
      code: 'RESTORE_NOT_CONFIRMED',
    });
    expect(confirms(docker)).toBe(0);
    await confirmRestore(ctx, PROJECT);
    expect(confirms(docker)).toBe(1);
  });

  it('CONTROL: with no restore waiting the confirmation is refused', async () => {
    const { ctx, restore } = scenario('nothing-waits');
    await restore();
    await expect(confirmRestore(ctx, PROJECT)).rejects.toMatchObject({ code: 'RESTORE_NOTHING_TO_CONFIRM' });
  });
});
