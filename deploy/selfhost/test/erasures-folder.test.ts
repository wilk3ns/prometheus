// T8 P17.3: the folder of this computer the core exports the erasure record into, with a fake Docker that records every call. What the core really can write there is proven by the real stack.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { erasuresFileName } from '@prometheus/erasures-export';
import { afterAll, describe, expect, it } from 'vitest';
import {
  assertErasuresFolder,
  erasuresFolder,
  exportsIn,
  prepareErasuresFolder,
  pruneErasures,
} from '../cli/erasures-folder.js';
import { DEFAULT_PROJECT, REPO_ROOT, pathsFor } from '../cli/layout.js';
import { assertAction } from '../cli/secret-plan.js';
import { FakeDocker } from './support/fake-docker.js';

const work = mkdtempSync(join(tmpdir(), 'selfhost-erasures-folder-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const PROJECT = 'prometheus-probe-p173-unit';
const userOf = (args: readonly string[]): string | undefined => args[args.indexOf('--user') + 1];
const mountOf = (args: readonly string[]): string | undefined => args[args.indexOf('--mount') + 1];

describe('[T8 P17.3] the folder of the erasure exports', () => {
  it('is in the home folder of the founder for the real deployment, and in the temporary one for a scratch project', () => {
    expect(pathsFor(DEFAULT_PROJECT).erasures).toBe(join(homedir(), 'prometheus-erasures', DEFAULT_PROJECT));
    expect(pathsFor(PROJECT).erasures).toBe(join(tmpdir(), 'prometheus-erasures', PROJECT));
    expect(pathsFor(DEFAULT_PROJECT, work).erasures.startsWith(tmpdir())).toBe(true);
  });

  it('is never inside the program folder, and never has a name Docker would read as two', () => {
    expect(() => erasuresFolder(join(REPO_ROOT, 'exports'))).toThrow('BACKUP_PATH_REFUSED');
    expect(() => erasuresFolder(join(work, 'a,readonly'))).toThrow('INIT_INPUT_INVALID');
    expect(erasuresFolder(join(work, 'a b'))).toBe(join(work, 'a b').replaceAll('\\', '/'));
  });

  it('is made, given to the core and proven by a file written as the core', async () => {
    const dir = erasuresFolder(join(work, 'made', 'here'));
    const docker = new FakeDocker();
    await prepareErasuresFolder({ docker, project: PROJECT }, dir);
    expect(existsSync(dir)).toBe(true);
    expect(docker.calls.map(({ args }) => [userOf(args), mountOf(args)])).toEqual([
      ['0:0', `type=bind,source=${dir},target=/vol/erasures`],
      ['10010:10010', `type=bind,source=${dir},target=/vol/erasures`],
    ]);
    expect(docker.calls[0]?.args.join(' ')).toContain('chown 10010:10010 /vol/erasures');
  });

  it('CONTROL: a folder the core cannot write is refused by name, whatever the change of owner said', async () => {
    const docker = new FakeDocker([
      (args) =>
        userOf(args) === '10010:10010'
          ? { code: 1, stderr: 'sh: .write-test: Permission denied\n' }
          : undefined,
    ]);
    await expect(
      prepareErasuresFolder({ docker, project: PROJECT }, erasuresFolder(join(work, 'locked'))),
    ).rejects.toMatchObject({
      code: 'ERASURES_DIR_UNUSABLE',
      details: ['sh: .write-test: Permission denied'],
    });
    expect(() => assertErasuresFolder(join(work, 'unplugged'))).toThrow('ERASURES_DIR_UNUSABLE');
  });

  it('holds exports among other files, and loses only those no backup can need (30 days and 5 more)', async () => {
    const dir = join(work, 'aged');
    mkdirSync(dir);
    const now = new Date('2027-03-01T00:00:00Z');
    const daysAgo = (days: number): string => erasuresFileName(new Date(now.getTime() - days * 86_400_000));
    for (const name of [daysAgo(36), daysAgo(34), daysAgo(1), 'notes.txt'])
      writeFileSync(join(dir, name), '');
    expect(exportsIn(dir).map((file) => file.name)).toEqual([daysAgo(36), daysAgo(34), daysAgo(1)]);
    expect(exportsIn(join(work, 'nowhere'))).toEqual([]);
    const docker = new FakeDocker();
    expect(await pruneErasures({ docker, project: PROJECT }, dir, now)).toBe(1);
    expect(docker.calls[0]?.args.slice(-2)).toEqual(['sh', daysAgo(36)]);
    // CONTROL: with nothing old enough no container is started
    expect(await pruneErasures({ docker, project: PROJECT }, dir, new Date('2027-02-28T00:00:00Z'))).toBe(0);
    expect(docker.calls).toHaveLength(1);
  });

  it('its key is not rotated or set: the exports already written could not be read any more', () => {
    for (const action of ['rotate', 'set'] as const)
      expect(() => assertAction(action, 'erasures_export_passphrase')).toThrow('SECRET_NOT_ROTATABLE');
    // CONTROL
    expect(() => assertAction('rotate', 'valkey_password')).not.toThrow();
  });
});
