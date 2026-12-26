#!/usr/bin/env node
/**
 * `node scripts/image-digests.mjs core=<image> ops-api=<image> migrate=<image> edge=<image> web-ssr=<image> doc-sandbox=<image> wiki-curator=<image> curator-net=<image> [--out <file>]` (R1 early read M-12): the record of WHICH eight images a build produced, so that "rehearsal
 * runs the exact production images" and "the same digests serve self-hosted and Azure" have a producer. It prints (or writes) one JSON document: the commit, the pnpm pin, the two base pins and, per role,
 * the image reference and its content id (`docker image inspect .Id`, the digest of the image configuration). The CI job `prod-images` uploads it as an artifact; the machine that starts a stack (the founder's
 * `selfhost:up`, or Azure after `docker push`, whose registry manifest digest is then added next to the id) names the same six images. Exit 3 on a missing role or an image Docker does not know.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROLES = Object.freeze([
  'core',
  'ops-api',
  'migrate',
  'edge',
  'web-ssr',
  'doc-sandbox',
  'wiki-curator',
  'curator-net',
]);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Pure: the record from what was read. `images` maps each role to `{ reference, id }`. */
export function buildDigestRecord({ commit, packageManager, bases, images }) {
  const missing = ROLES.filter((role) => images[role] === undefined);
  if (missing.length > 0) throw new Error(`image-digests: no image for ${missing.join(', ')}`);
  for (const role of ROLES)
    if (!/^sha256:[0-9a-f]{64}$/.test(images[role].id))
      throw new Error(`image-digests: ${role} has no content id (${String(images[role].id)})`);
  return {
    format: 1,
    commit,
    packageManager,
    bases,
    images: Object.fromEntries(ROLES.map((role) => [role, images[role]])),
  };
}

function main() {
  const args = process.argv.slice(2);
  const images = {};
  let out;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--out') out = args[++i];
    else {
      const eq = arg.indexOf('=');
      if (eq < 1) throw new Error(`unknown argument ${arg}`);
      const role = arg.slice(0, eq);
      const reference = arg.slice(eq + 1);
      if (!ROLES.includes(role)) throw new Error(`unknown role ${role}`);
      const inspected = spawnSync('docker', ['image', 'inspect', reference, '--format', '{{.Id}}'], {
        encoding: 'utf8',
      });
      if (inspected.status !== 0)
        throw new Error(`docker image inspect ${reference}: ${inspected.stderr.trim()}`);
      images[role] = { reference, id: inspected.stdout.trim() };
    }
  }
  const commit =
    process.env.GITHUB_SHA ??
    spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const record = buildDigestRecord({
    commit,
    packageManager: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).packageManager,
    bases: JSON.parse(readFileSync(join(ROOT, 'deploy/images/base-digests.json'), 'utf8')),
    images,
  });
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (out === undefined) process.stdout.write(text);
  else writeFileSync(out, text);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(3);
  }
}
