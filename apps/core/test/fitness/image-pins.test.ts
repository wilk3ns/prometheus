import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { prunePackage } from '../../../../deploy/images/prune-package-tree.mjs';
import { buildDigestRecord, ROLES } from '../../../../scripts/image-digests.mjs';
import { IMAGE_ALLOWLIST } from '../../../../scripts/prod-image-rules.mjs';

/**
 * [R1 early read M-10, M-11, M-12][ADR-S-T8-03] the pins the images are built from, compared with what the check and CI use: the Dockerfile's base digests with `base-digests.json` (the LABEL the check reads
 * is hand-written, so the FROM lines and the JSON must be the same strings), the pnpm version AND its tarball hash in the Dockerfile with `packageManager`, and the prune step that makes the
 * exclusion of local code structural.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const dockerfile = readFileSync(join(REPO, 'deploy/images/Dockerfile'), 'utf8');
const pins = JSON.parse(readFileSync(join(REPO, 'deploy/images/base-digests.json'), 'utf8')) as Record<
  string,
  string
>;
const rootPackage = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
  packageManager: string;
};

describe('[M-10] the base pins: the Dockerfile and base-digests.json are the same strings', () => {
  it('every node FROM, the base-digest LABELs and the caddy FROM and label carry the digests of the JSON', () => {
    const nodeFrom = [...dockerfile.matchAll(/^FROM node:24-alpine@(sha256:[0-9a-f]{64})/gm)].map(
      (m) => m[1],
    );
    expect(nodeFrom.length).toBeGreaterThanOrEqual(7);
    for (const digest of nodeFrom) expect(digest).toBe(pins['node-alpine']);
    const slimFrom = [...dockerfile.matchAll(/^FROM node:24-bookworm-slim@(sha256:[0-9a-f]{64})/gm)].map(
      (m) => m[1],
    );
    expect(slimFrom).toEqual([pins['node-bookworm-slim'], pins['node-bookworm-slim']]);
    // every runtime stage's LABEL is the digest of ITS OWN `FROM`
    const stages = dockerfile.split(/^(?=FROM )/m);
    const labelled = stages.filter((stage) => stage.includes('org.opencontainers.image.base.digest='));
    // the eight images of the deployment: seven stages carry the label themselves, `core` and `ops-api` are `FROM runtime`
    expect(labelled.length).toBe(7);
    const byName = new Map(
      stages.map((stage) => [/^FROM \S+ AS (\S+)/.exec(stage)?.[1] ?? '', stage] as const),
    );
    const isLabelled = (name: string): boolean => {
      const stage = byName.get(name);
      if (stage === undefined) return false;
      if (labelled.includes(stage)) return true;
      return isLabelled(/^FROM (\S+)/.exec(stage)?.[1] ?? '');
    };
    const images = [
      'core',
      'ops-api',
      'migrate',
      'edge',
      'web-ssr',
      'curator-net',
      'doc-sandbox',
      'wiki-curator',
    ];
    expect(images.filter(isLabelled)).toEqual(images);
    expect(isLabelled('build')).toBe(false);
    for (const stage of labelled) {
      const from = /^FROM \S+@(sha256:[0-9a-f]{64})/.exec(stage)?.[1];
      const label = /org\.opencontainers\.image\.base\.digest="(sha256:[0-9a-f]{64})"/.exec(stage)?.[1];
      expect(label).toBe(from);
    }
    const caddyFrom = [...dockerfile.matchAll(/^FROM caddy@(sha256:[0-9a-f]{64})/gm)].map((m) => m[1]);
    expect(caddyFrom).toEqual([pins['caddy']]);
    expect(dockerfile).toContain(`com.prometheus.edge.caddy.digest="${pins['caddy']}"`);
  });

  it('CONTROL: a changed FROM line is not the JSON digest (the comparison can fail)', () => {
    const edited = dockerfile.replace(pins['node-alpine'] ?? '', `sha256:${'0'.repeat(64)}`);
    const first = /^FROM node:24-alpine@(sha256:[0-9a-f]{64})/m.exec(edited)?.[1];
    expect(first).not.toBe(pins['node-alpine']);
  });
});

describe('[M-12] pnpm is fetched with its integrity hash', () => {
  it('packageManager carries version and sha512, and every corepack step in the Dockerfile prepares exactly that string', () => {
    expect(rootPackage.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/);
    const steps = [...dockerfile.matchAll(/corepack prepare (\S+) --activate/g)].map((m) => m[1]);
    expect(steps.length).toBeGreaterThanOrEqual(3);
    for (const step of steps) expect(step).toBe(rootPackage.packageManager);
  });

  it('CONTROL: a step without the hash does not match packageManager', () => {
    const [name = ''] = rootPackage.packageManager.split('+');
    expect(name).not.toBe(rootPackage.packageManager);
    expect(rootPackage.packageManager).toMatch(/\+sha512\./);
  });
});

describe('[M-11] the prune step: the exclusion of local code is structural and uses the one allow-list', () => {
  const work = mkdtempSync(join(tmpdir(), 'prune-'));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  const file = (path: string, text = 'x'): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  it('every build stage that deploys a tree runs the prune script on it, after `pnpm deploy`', () => {
    const deploys = [...dockerfile.matchAll(/pnpm --filter "[^"]+" deploy --prod (\/out(?:-ssr)?)/g)].map(
      (m) => m[1],
    );
    expect(deploys.sort()).toEqual(['/out', '/out', '/out', '/out', '/out-ssr']);
    for (const tree of new Set(deploys))
      expect(dockerfile, `${tree} is never pruned`).toMatch(
        new RegExp(`prune-package-tree\\.mjs ${tree}(?!-)`),
      );
    expect(dockerfile).not.toMatch(/rm -rf \/out[^\n]*infra-adapters\/dist\/local/);
  });

  it('removes the ./dev, ./local, ./testing exports and every dist entry the list does not name, and keeps the listed ones', () => {
    const dir = join(work, 'infra-adapters');
    file(
      join(dir, 'package.json'),
      JSON.stringify({
        name: '@prometheus/infra-adapters',
        exports: {
          './smtp': './dist/smtp/index.js',
          './local': './dist/local/index.js',
          './testing': './dist/testing/index.js',
        },
      }),
    );
    for (const entry of ['smtp/index.js', 'local/index.js', 'testing/index.js', 'fakes/index.js', 'stray.js'])
      file(join(dir, 'dist', entry));
    const result = prunePackage(dir, IMAGE_ALLOWLIST);
    expect(result.removedExports.sort()).toEqual(['./local', './testing']);
    expect(readdirSync(join(dir, 'dist')).sort()).toEqual(['smtp']);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { exports: object };
    expect(Object.keys(manifest.exports)).toEqual(['./smtp']);
  });

  it('config: the dev loader (.js, .d.ts and maps) goes, explicit-settings stays; a package the list does not name only loses the local export keys', () => {
    const config = join(work, 'config');
    file(
      join(config, 'package.json'),
      JSON.stringify({
        name: '@prometheus/config',
        exports: { '.': './dist/index.js', './dev': './dist/dev-core.js' },
      }),
    );
    for (const f of [
      'index.js',
      'index.d.ts',
      'explicit-settings.js',
      'dev-core.js',
      'dev-core.d.ts',
      'dev-core.js.map',
    ])
      file(join(config, 'dist', f));
    prunePackage(config, IMAGE_ALLOWLIST);
    expect(readdirSync(join(config, 'dist')).sort()).toEqual([
      'explicit-settings.js',
      'index.d.ts',
      'index.js',
    ]);
    const db = join(work, 'db');
    file(
      join(db, 'package.json'),
      JSON.stringify({
        name: '@prometheus/db',
        exports: { '.': './dist/index.js', './testing': './test/testing.ts' },
      }),
    );
    file(join(db, 'dist', 'index.js'));
    file(join(db, 'dist', 'anything.js'));
    const result = prunePackage(db, IMAGE_ALLOWLIST);
    expect(result.removedExports).toEqual(['./testing']);
    expect(existsSync(join(db, 'dist', 'anything.js'))).toBe(true);
  });

  it('CONTROL: with an empty allow-list nothing would be pruned, so the pruning above is the list at work', () => {
    const dir = join(work, 'control');
    file(join(dir, 'package.json'), JSON.stringify({ name: '@prometheus/infra-adapters', exports: {} }));
    file(join(dir, 'dist', 'local', 'index.js'));
    prunePackage(dir, { ...IMAGE_ALLOWLIST, neverExported: [], packages: {} });
    expect(existsSync(join(dir, 'dist', 'local', 'index.js'))).toBe(true);
  });
});

describe('[M-12] the digest record CI carries as an artifact', () => {
  const id = (n: number): string => `sha256:${String(n).repeat(64)}`;
  const images = Object.fromEntries(
    ROLES.map((role, i) => [role, { reference: `prometheus/${role}:ci`, id: id(i + 1) }]),
  );
  const input = { commit: 'abc', packageManager: rootPackage.packageManager, bases: pins, images };

  it('names all eight roles with their content ids, the pnpm pin and both base pins', () => {
    const record = buildDigestRecord(input);
    expect(Object.keys(record.images)).toEqual([
      'core',
      'ops-api',
      'migrate',
      'edge',
      'web-ssr',
      'doc-sandbox',
      'wiki-curator',
      'curator-net',
    ]);
    expect(record.bases).toEqual(pins);
    expect(record.packageManager).toBe(rootPackage.packageManager);
  });

  it('CONTROL: a missing role or a malformed id is refused (a partial record would prove nothing)', () => {
    const { edge: _edge, ...fewer } = images;
    expect(() => buildDigestRecord({ ...input, images: fewer })).toThrow(/no image for edge/);
    expect(() =>
      buildDigestRecord({ ...input, images: { ...images, core: { reference: 'x', id: 'latest' } } }),
    ).toThrow(/no content id/);
  });

  it('CI uploads it from the job that builds the eight images and checks them', () => {
    const ci = readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toMatch(
      /node scripts\/image-digests\.mjs[^\n]*core=prometheus\/core:ci[^\n]*web-ssr=prometheus\/web-ssr:ci[^\n]*doc-sandbox=prometheus\/doc-sandbox:ci[^\n]*wiki-curator=prometheus\/wiki-curator:ci[^\n]*curator-net=prometheus\/curator-net:ci/,
    );
    expect(ci).toMatch(/actions\/upload-artifact@v4[\s\S]*?name: image-digests/);
  });
});
