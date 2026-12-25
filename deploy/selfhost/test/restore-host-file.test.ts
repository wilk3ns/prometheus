// T8 P17.0 (ARCHITECT-R2-C2 N-2): the last host file of a restore is written after the restore is complete, so failing to write it does not remove what was restored. With a fake Docker; the real restore
// runs in `backup-restore.docker.test.ts`.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_FILE, ROLES_FILE, SECRETS_FILE } from '../cli/backup/backup.js';
import { deriveKey, newHeader, serialiseHeader } from '../cli/backup/crypto.js';
import { LAST_BACKUP_FILE, readInstant } from '../cli/backup/export-age.js';
import {
  HEADER_FILE,
  MANIFEST_FILE,
  writeEncryptedText,
  writeSums,
  type FileFact,
  type Manifest,
} from '../cli/backup/format.js';
import { runRestore, type RestoreContext } from '../cli/backup/restore.js';
import { INIT_STATE_FORMAT, serialiseInitState, type InitState } from '../cli/init-state.js';
import { pathsFor, volumesFor } from '../cli/layout.js';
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

function scenario(name: string, responders: readonly Responder[] = []) {
  const paths = pathsFor(PROJECT, join(work, name));
  mkdirSync(paths.generated, { recursive: true });
  const said: string[] = [];
  const made = new Set<string>();
  const docker = new FakeDocker([
    dockerRunning,
    ...responders,
    // the volumes of the target: none at first, then those the restore made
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
  const restore = (): Promise<void> =>
    runRestore(ctx, { from, passphrase: PASSPHRASE, confirm: PROJECT, acceptMissingErasures: true });
  return { docker, paths, said, restore };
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
