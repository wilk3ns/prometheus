import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';

/**
 * A private copy of the repository tree for tests that must PLANT files to prove a rule can fail (dependency-cruiser fixtures).
 *
 * R1 HIGH-2b: such fixtures were written into the real source tree, where a scan, a build or a test running at the same moment (t8-vendor-ports-l0 scanning `apps/core/src`) could see them.
 * Here the tree is copied (tracked and untracked-not-ignored files; about 4 MB) into a directory under the OS temp folder, and the workspace links are rebuilt so that `@prometheus/*`
 * resolves to the COPY of each package: paths such as `^packages/infra-adapters/` and `^apps/core/src/modules/` then mean the same thing they mean in the repository, and nothing
 * the copy contains is visible from the repository. Third-party packages stay where pnpm put them (read-only, never written).
 */
export interface Sandbox {
  /** the copy's root: the working directory of every `cruise` */
  readonly root: string;
  /** write a file at a repository-relative path of the COPY and return its absolute path */
  plant(dir: string, name: string, source: string): string;
  /** run dependency-cruiser over one file of the copy with the copy's own `.dependency-cruiser.cjs` (or another config) */
  cruise(file: string, config?: string): { status: number; out: string };
  dispose(): void;
}

const SKIP_LINKS = new Set(['.bin', '.cache', '.vite', '.modules.yaml', '.pnpm']);

function listTree(realRoot: string): string[] {
  const r = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: realRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git ls-files: ${r.stderr}`);
  return r.stdout.split('\0').filter((p) => p !== '' && existsSync(join(realRoot, p)));
}

/** the package directories of the copy: every directory with a package.json, the root included */
const packageDirs = (files: readonly string[]): string[] =>
  files.filter((f) => f === 'package.json' || f.endsWith('/package.json')).map((f) => dirname(f));

function linkTarget(realRoot: string, root: string, entry: string): string {
  const real = realpathSync(entry);
  const inRepo = relative(realRoot, real);
  const outside = inRepo.startsWith('..') || inRepo === '';
  const inModules = inRepo.split(sep)[0] === 'node_modules';
  // a workspace package resolves to its copy; everything else (the pnpm store) stays where it is
  return outside || inModules ? real : join(root, inRepo);
}

/** removes the links under one `node_modules` of the copy (and the folder itself when it is itself a link); never touches a link's target */
function unlinkLinks(folder: string): void {
  if (!existsSync(folder)) return;
  if (lstatSync(folder).isSymbolicLink()) {
    unlinkSync(folder);
    return;
  }
  for (const name of readdirSync(folder)) {
    const entry = join(folder, name);
    if (lstatSync(entry).isSymbolicLink()) unlinkSync(entry);
    else if (name.startsWith('@')) for (const inner of readdirSync(entry)) unlinkSync(join(entry, inner));
  }
}

function mirrorNodeModules(realRoot: string, root: string, dir: string): void {
  const source = join(realRoot, dir, 'node_modules');
  if (!existsSync(source)) return;
  const target = join(root, dir, 'node_modules');
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (SKIP_LINKS.has(name)) continue;
    const entry = join(source, name);
    if (name.startsWith('@')) {
      mkdirSync(join(target, name), { recursive: true });
      for (const inner of readdirSync(entry))
        symlinkSync(linkTarget(realRoot, root, join(entry, inner)), join(target, name, inner), 'junction');
    } else {
      symlinkSync(linkTarget(realRoot, root, entry), join(target, name), 'junction');
    }
  }
}

export const SANDBOX_PREFIX = 'prometheus-dc-sandbox-';
const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Removes every link under `dir` AS A LINK, walking with `lstat` only: a directory is entered only when it is a real directory, so the walk can never leave the tree through a symlink or a Windows
 * junction (Node reports a junction as a symbolic link).
 */
function unlinkEveryLink(dir: string): void {
  for (const name of readdirSync(dir)) {
    const entry = join(dir, name);
    const stat = lstatSync(entry);
    if (stat.isSymbolicLink()) unlinkSync(entry);
    else if (stat.isDirectory()) unlinkEveryLink(entry);
  }
}

/**
 * A crash (or a killed run) leaves `prometheus-dc-sandbox-*` behind, with junctions into the real `node_modules`. Removes the ones OLDER than a day: only direct children of `parent` that are real
 * directories (never a link), only with this module's own prefix, every link unlinked first, then the folder. A younger folder may belong to a run that is still going. Returns the names removed.
 */
export function sweepOrphanSandboxes(parent: string = tmpdir(), now: number = Date.now()): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(SANDBOX_PREFIX)) continue;
    const folder = join(parent, name);
    try {
      const stat = lstatSync(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink() || now - stat.mtimeMs < ORPHAN_AGE_MS) continue;
      unlinkEveryLink(folder);
      rmSync(folder, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // another run removed it first, or it is not ours to read: leave it
    }
  }
  return removed;
}

/** A sandbox that is created when a test first needs it (not when the file is imported), and disposed only if it was. */
export function lazySandbox(realRoot: string): Sandbox {
  let made: Sandbox | undefined;
  const sandbox = (): Sandbox => (made ??= createSandbox(realRoot));
  return {
    get root() {
      return sandbox().root;
    },
    plant: (dir, name, source) => sandbox().plant(dir, name, source),
    cruise: (file, config) => sandbox().cruise(file, config),
    dispose() {
      made?.dispose();
      made = undefined;
    },
  };
}

export function createSandbox(realRoot: string): Sandbox {
  sweepOrphanSandboxes();
  const root = mkdtempSync(join(tmpdir(), SANDBOX_PREFIX));
  const files = listTree(realRoot);
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(realRoot, file), join(root, file));
  }
  for (const dir of packageDirs(files)) {
    if (dir === '.') symlinkSync(join(realRoot, 'node_modules'), join(root, 'node_modules'), 'junction');
    else mirrorNodeModules(realRoot, root, dir);
  }
  const bin = join(realRoot, 'node_modules', 'dependency-cruiser', 'bin', 'dependency-cruiser.mjs');
  return {
    root,
    plant(dir, name, source) {
      const folder = join(root, dir);
      mkdirSync(folder, { recursive: true });
      const file = join(folder, name);
      writeFileSync(file, source);
      return file;
    },
    cruise(file, config = '.dependency-cruiser.cjs') {
      const r = spawnSync(
        process.execPath,
        [bin, '--config', config, '--output-type', 'err', relative(root, file).split(sep).join('/')],
        { cwd: root, encoding: 'utf8' },
      );
      return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
    },
    dispose() {
      // every link is removed AS A LINK first, so that the recursive removal below can never reach the real node_modules through one
      for (const dir of packageDirs(files)) unlinkLinks(join(root, dir, 'node_modules'));
      rmSync(root, { recursive: true, force: true });
    },
  };
}
