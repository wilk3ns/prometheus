import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lazySandbox, SANDBOX_PREFIX, sweepOrphanSandboxes } from './support/depcruise-sandbox.js';

/**
 * [R1 cycle 2 NIT] a crashed run leaves `prometheus-dc-sandbox-*` behind, with junctions into the real `node_modules`. The sweep removes the ones older than a day, only with that prefix, only real
 * directories, links unlinked before anything is removed, and it never reaches what a link points at. The sandbox itself is made when a test first needs it.
 */
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const DAY = 24 * 60 * 60 * 1000;

function parentWith(): { parent: string; target: string } {
  const base = mkdtempSync(join(tmpdir(), 'dc-sweep-test-'));
  made.push(base);
  const target = join(base, 'real-node-modules');
  mkdirSync(join(target, 'pkg'), { recursive: true });
  writeFileSync(join(target, 'pkg', 'index.js'), 'x');
  const parent = join(base, 'tmp');
  mkdirSync(parent);
  return { parent, target };
}
function orphan(parent: string, name: string, target: string, ageMs: number): string {
  const folder = join(parent, name);
  mkdirSync(join(folder, 'apps', 'core', 'node_modules'), { recursive: true });
  writeFileSync(join(folder, 'apps', 'core', 'file.ts'), 'x');
  symlinkSync(target, join(folder, 'apps', 'core', 'node_modules', 'link'), 'junction');
  const when = new Date(Date.now() - ageMs);
  utimesSync(folder, when, when);
  return folder;
}

describe('[R1 cycle 2] orphaned depcruise sandboxes are swept safely', () => {
  it('an old folder with the prefix is removed, its links first: what the junction pointed at is untouched', () => {
    const { parent, target } = parentWith();
    const old = orphan(parent, `${SANDBOX_PREFIX}old`, target, 2 * DAY);
    expect(sweepOrphanSandboxes(parent)).toEqual([`${SANDBOX_PREFIX}old`]);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(target, 'pkg', 'index.js'))).toBe(true);
  });

  it('a folder younger than a day (another run may be using it) and a folder with another prefix are left alone', () => {
    const { parent, target } = parentWith();
    const young = orphan(parent, `${SANDBOX_PREFIX}young`, target, DAY / 2);
    const other = orphan(parent, 'someone-elses-folder', target, 3 * DAY);
    expect(sweepOrphanSandboxes(parent)).toEqual([]);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('a link that merely carries the prefix is never entered or removed as a folder', () => {
    const { parent, target } = parentWith();
    const link = join(parent, `${SANDBOX_PREFIX}link`);
    symlinkSync(target, link, 'junction');
    expect(sweepOrphanSandboxes(parent)).toEqual([]);
    expect(existsSync(join(target, 'pkg', 'index.js'))).toBe(true);
  });

  it('the sandbox is created by the first use, not by making the handle; disposing a handle never used makes and removes nothing', () => {
    const handle = lazySandbox(process.cwd());
    const before = new Set(sweepList());
    handle.dispose();
    expect(new Set(sweepList())).toEqual(before);
  });
});

/** the folders with the sandbox prefix now in the OS temp folder */
const sweepList = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith(SANDBOX_PREFIX));
