#!/usr/bin/env node
/**
 * `node prune-package-tree.mjs <deployed-tree>` (R1 early read M-11), run by the Dockerfile on the `pnpm deploy --prod` output of every image. The exclusion of local, dev and test code is
 * STRUCTURAL: instead of removing three named paths, it keeps of each listed workspace package only what `image-allowlist.json` names, and it removes the `./dev`, `./local` and `./testing`
 * export keys from every `@prometheus/*` manifest so nothing in an image can even resolve them. A new local directory is not in the image until it is listed, and `pnpm prod-image-check` proves the
 * result against the same file. Exit 3 on a malformed tree.
 */
import { readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** `ai.js`, `ai.d.ts`, `ai.js.map` and `ai.d.ts.map` are all the entry `ai`. */
export const entryName = (file) =>
  file.replace(/(?:\.d)?\.(?:m?js|ts|cjs|mts)(?:\.map)?$/, '').replace(/\.map$/, '');

function* packageDirs(root) {
  const seen = new Set();
  const pnpm = join(root, 'node_modules', '.pnpm');
  const scopes = [join(root, 'node_modules', '@prometheus')];
  for (const entry of safeList(pnpm))
    if (entry.startsWith('@prometheus+')) scopes.push(join(pnpm, entry, 'node_modules', '@prometheus'));
  for (const scope of scopes)
    for (const name of safeList(scope)) {
      const dir = join(scope, name);
      let real;
      try {
        real = realpathSync(dir);
      } catch {
        continue;
      }
      if (seen.has(real) || !statSync(real).isDirectory()) continue;
      seen.add(real);
      yield real;
    }
}

function safeList(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function prunePackage(dir, allowlist) {
  const manifestPath = join(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const removedExports = [];
  if (manifest.exports !== undefined && typeof manifest.exports === 'object')
    for (const key of allowlist.neverExported)
      if (key in manifest.exports) {
        delete manifest.exports[key];
        removedExports.push(key);
      }
  const removedEntries = [];
  const listed = allowlist.packages[manifest.name];
  if (listed !== undefined) {
    const keep = new Set(listed.dist);
    const dist = join(dir, 'dist');
    for (const file of safeList(dist))
      if (!keep.has(entryName(file))) {
        rmSync(join(dist, file), { recursive: true, force: true });
        removedEntries.push(file);
      }
  }
  if (removedExports.length > 0) writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { name: manifest.name, removedExports, removedEntries };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = process.argv[2];
  if (root === undefined) {
    console.error('usage: prune-package-tree.mjs <deployed-tree>');
    process.exit(3);
  }
  const allowlist = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'image-allowlist.json'), 'utf8'),
  );
  let packages = 0;
  for (const dir of packageDirs(root)) {
    const result = prunePackage(dir, allowlist);
    packages += 1;
    if (result.removedExports.length > 0 || result.removedEntries.length > 0)
      console.log(JSON.stringify(result));
  }
  if (packages === 0) {
    console.error(`no @prometheus package found under ${root}`);
    process.exit(3);
  }
}
