import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { SelfhostError, renderRefusal } from '../cli/errors.js';
import { IMAGE_ROLES, assertImagesCurrent, resolveImages, settingKey } from '../cli/images.js';
import { Settings } from '../cli/settings.js';
import { SOURCE_HASH_LABEL, contextFiles, inContext, parseIgnore, sourceHash } from '../cli/source-hash.js';
import { FakeDocker, type Responder } from './support/fake-docker.js';

/**
 * [R1 S-4] IMAGES_OUTDATED: the images carry a hash of the sources they were built from; `up` without `--build` refuses, before it starts anything, when they are older than the sources on this
 * computer, and names the command to run. The founder's plain `pnpm selfhost:up` right after an update ends in that sentence, never in a restart loop.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const work = mkdtempSync(join(tmpdir(), 'selfhost-source-hash-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const PROJECT = 'prometheus-probe-r1fix-unit';

const put = (root: string, path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** A tiny repository: the real Dockerfile and allow-list, one core source file, files that no image is built from. */
function miniRepo(name: string): string {
  const root = join(work, name);
  for (const file of ['Dockerfile', 'Dockerfile.dockerignore'])
    cpSync(join(REPO, 'deploy/images', file), join(root, 'deploy/images', file));
  put(root, 'package.json', '{}');
  put(root, 'apps/core/src/main.ts', 'export const a = 1;\n');
  put(root, 'apps/core/test/main.test.ts', 'test\n');
  put(root, 'apps/core/dist/main.js', 'built\n');
  put(root, 'README.md', 'docs\n');
  return root;
}

describe('[R1 S-4] the build context, as the allow-list describes it', () => {
  // the real file, read through the same parser the hash uses
  const real = parseIgnore(readFileSync(join(REPO, 'deploy/images/Dockerfile.dockerignore'), 'utf8'));
  it('sources are in, tests, build output, secrets, documents and maps are out, the workspace manifests of every importer are in', () => {
    const inside = [
      'package.json',
      'apps/core/src/bootstrap.ts',
      'packages/kernel/src/index.ts',
      'db/migrations/202611260001_x.sql',
      'deploy/edge/render-caddyfile.mjs',
      'tests/e2e/package.json',
      'apps/web-ssr/src/main.ts',
    ];
    const outside = [
      'README.md',
      'apps/core/test/a.test.ts',
      'apps/core/dist/main.js',
      'apps/core/.env',
      'apps/core/src/.secrets/x',
      'packages/kernel/src/index.js.map',
      'tests/e2e/test/a.ts',
      'deploy/compose/compose.yaml',
      'cassettes/a.json',
    ];
    for (const path of inside) expect(inContext(real, path), path).toBe(true);
    for (const path of outside) expect(inContext(real, path), path).toBe(false);
  });

  it('the last matching line decides, and a pattern matches a path or any parent of it', () => {
    const rules = parseIgnore('*\n!/a\n**/t\n!/a/*/keep.txt\n');
    expect(inContext(rules, 'a/x.txt')).toBe(true);
    expect(inContext(rules, 'a/t/x.txt')).toBe(false);
    // the LAST line that matches decides: `!/a/*/keep.txt` re-includes a file under an excluded directory
    expect(inContext(rules, 'a/t/keep.txt')).toBe(true);
    expect(inContext(rules, 'a/t/other.txt')).toBe(false);
    expect(inContext(rules, 'a/b/keep.txt')).toBe(true);
    expect(inContext(rules, 'b/x.txt')).toBe(false);
  });
});

describe('[R1 S-4] the source hash', () => {
  it('changes with a source file, a new source file and the Dockerfile; never with a test, a document or build output', () => {
    const root = miniRepo('hash');
    const base = sourceHash(root);
    expect(contextFiles(root)).toContain('apps/core/src/main.ts');
    expect(contextFiles(root)).not.toContain('README.md');
    put(root, 'README.md', 'changed docs\n');
    put(root, 'apps/core/test/main.test.ts', 'changed test\n');
    put(root, 'apps/core/dist/main.js', 'rebuilt\n');
    expect(sourceHash(root)).toBe(base);
    put(root, 'apps/core/src/main.ts', 'export const a = 2;\n');
    const edited = sourceHash(root);
    expect(edited).not.toBe(base);
    put(root, 'apps/core/src/new.ts', 'export const b = 1;\n');
    const added = sourceHash(root);
    expect(added).not.toBe(edited);
    put(root, 'deploy/images/Dockerfile', `${'# changed\n'}`);
    expect(sourceHash(root)).not.toBe(added);
  });
});

const OLD = 'b'.repeat(64);

/** Docker with images whose source label is given per reference (`undefined`: no such image; `''`: an image without the label). */
function docker(labels: Record<string, string | undefined>): FakeDocker {
  const responder: Responder = (args) => {
    if (args[0] !== 'image' || args[1] !== 'inspect') return undefined;
    expect(args[3]).toBe('--format');
    expect(args[4]).toContain(SOURCE_HASH_LABEL);
    const label = labels[args[2] ?? ''];
    return label === undefined ? { code: 1 } : { stdout: `${label}\n` };
  };
  return new FakeDocker([responder]);
}
const ctx = (fake: FakeDocker) => ({ docker: fake, project: PROJECT, say: () => undefined });
const refusal = async (run: Promise<unknown>): Promise<SelfhostError> => {
  try {
    await run;
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[R1 S-4] assertImagesCurrent', () => {
  const root = miniRepo('current');
  const current = sourceHash(root);
  const tags = (label: string | undefined): Record<string, string | undefined> =>
    Object.fromEntries(IMAGE_ROLES.map((role) => [`${PROJECT}/${role}:local`, label]));

  it('images built from the sources on this computer pass; so does a deployment whose images do not exist yet (they are built)', async () => {
    await assertImagesCurrent(ctx(docker(tags(current))), new Settings(), root);
    await assertImagesCurrent(ctx(docker(tags(undefined))), new Settings(), root);
  });

  it('control: older images are refused with IMAGES_OUTDATED, the command to run, every role named, and nothing but `image inspect` was called', async () => {
    const fake = docker(tags(OLD));
    const error = await refusal(assertImagesCurrent(ctx(fake), new Settings(), root));
    expect(error.code).toBe('IMAGES_OUTDATED');
    expect(error.status).toBe(3);
    expect(error.nextStep).toContain('pnpm selfhost:up --build');
    expect(error.nextStep).toContain('Nothing was started');
    for (const role of IMAGE_ROLES) expect(error.sentence).toContain(role);
    // one sentence and the command: no list of hashes under it
    expect(error.details).toEqual([]);
    expect(renderRefusal(error)).not.toMatch(/[0-9a-f]{12}/);
    expect(renderRefusal(error).split('\n')).toHaveLength(3);
    expect(fake.calls.every((call) => call.args[0] === 'image' && call.args[1] === 'inspect')).toBe(true);
  });

  it('control: an image built before the label existed is outdated too', async () => {
    const error = await refusal(assertImagesCurrent(ctx(docker(tags(''))), new Settings(), root));
    expect(error.code).toBe('IMAGES_OUTDATED');
    expect(error.sentence).toContain('were built from an older version');
    expect(error.details).toEqual([]);
  });

  it('the pinned image decides, not the tag: a deployment pinned to an old digest is refused even when the tag is new', async () => {
    const pinned = `${PROJECT}/core@sha256:${'1'.repeat(64)}`;
    const labels = { ...tags(current), [pinned]: OLD };
    const settings = new Settings([[settingKey('core'), pinned]]);
    const error = await refusal(assertImagesCurrent(ctx(docker(labels)), settings, root));
    expect(error.sentence).toContain('(core)');
    expect(error.details).toEqual([]);
  });

  it('a build puts the hash of the sources into the image as a label', async () => {
    const built: string[][] = [];
    const ids = new Map<string, string>();
    const fake = new FakeDocker([
      (args) => {
        if (args[0] === 'build') {
          built.push([...args]);
          ids.set(args[args.indexOf('-t') + 1] ?? '', `sha256:${String(built.length).repeat(64)}`);
          return {};
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const id = ids.get(args[2] ?? '');
          return id === undefined ? { code: 1 } : { stdout: `${id}\n` };
        }
        return undefined;
      },
    ]);
    await resolveImages(ctx(fake), new Settings(), true);
    expect(built).toHaveLength(IMAGE_ROLES.length);
    for (const args of built) {
      const label = args[args.indexOf('--label') + 1] ?? '';
      expect(label).toMatch(new RegExp(`^${SOURCE_HASH_LABEL}=[0-9a-f]{64}$`));
    }
  });
});
