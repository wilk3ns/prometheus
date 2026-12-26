#!/usr/bin/env node
/**
 * `pnpm prod-image-check <image> [--role core|ops-api|migrate|edge|web-ssr|doc-sandbox|wiki-curator|curator-net] [--edge-image <image>] [--expect-violations <n>] [--codes <A,B,...>] [--rules <a,b,...>|--all-rules] [--expect-path <substring,...>]`
 * (ADR-S-T8-03). For the image: `docker inspect` for its config, `docker create` + `docker export` for its files, then the rules of `prod-image-rules.mjs`.
 * Exit 0: no violation. Exit 1: violations (each printed as one JSON line with its code). Exit 3: the check itself failed (docker error, unreadable tar).
 * `--expect-violations <n>` / `--codes A,B` / `--rules a,b` / `--all-rules` (EVERY rule of the role-independent scope) / `--expect-path a,b` invert the check for the FAILING CONTROL: exit 0 only if at least n violations were found / EVERY listed code was reported / EVERY listed RULE was reported (a rule that shares its code with another is not covered by it) / EVERY listed substring is in the path of some violation.
 * Layers: `docker save` of the image is read layer by layer (past the pinned base's own), and key material that a layer holds and a later layer removes or overwrites is `layer-residue`, although the exported filesystem no longer shows it.
 * What it compares with the real world, not with the Dockerfile's own claims: the base image's `RootFS.Layers`, `Entrypoint` and `Env` (`docker image inspect` of the pinned digest; pulled by digest when absent), the role's `Cmd` and environment from `deploy/images/image-entries.json`, and, for the edge, the sha256 of `/usr/bin/caddy` against the pinned caddy image's.
 * A first-party file over the scan limit is a violation (`file-unscanned`), never skipped.
 * `--role web-ssr` needs `--edge-image <image>`: the label and the content id (`/app/web-build.id`) of the two web images must be equal (IMAGE_WEB_BUILD_MISMATCH).
 * The containers are named `<prefix>-<pid>` (prefix `prometheus-probe-imgcheck`, or `PROD_IMAGE_CHECK_PREFIX`) and removed by that exact name; nothing else on the host is touched.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_SCANNED_BYTES,
  RULE_IDS,
  WEB_BUILD_ID_PATH,
  WEB_BUILD_LABEL,
  checkCaddyBinary,
  checkConfig,
  checkOneShots,
  checkContent,
  checkLayerResidue,
  checkPath,
  checkSize,
  checkWebBuildPair,
  needsContent,
  rulesOfScope,
} from './prod-image-rules.mjs';
import { readImageLayers, sharedLayerCount } from './image-layers.mjs';
import { readTar } from './tar-stream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = process.env.PROD_IMAGE_CHECK_PREFIX ?? 'prometheus-probe-imgcheck';
const docker = (args, options = {}) =>
  spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });

function parseArgs(argv) {
  const out = {
    image: undefined,
    role: 'core',
    edgeImage: undefined,
    expect: undefined,
    codes: undefined,
    rules: undefined,
    paths: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--role') out.role = argv[++i];
    else if (a === '--edge-image') out.edgeImage = argv[++i];
    else if (a === '--expect-violations') out.expect = Number(argv[++i]);
    else if (a === '--all-rules') out.rules = rulesOfScope('any');
    else if (a === '--rules') out.rules = String(argv[++i]).split(',').filter(Boolean);
    else if (a === '--expect-path') out.paths = String(argv[++i]).split(',').filter(Boolean);
    else if (a === '--codes') out.codes = String(argv[++i]).split(',').filter(Boolean);
    else if (out.image === undefined && !a.startsWith('--')) out.image = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.role === 'web-ssr' && out.edgeImage === undefined)
    throw new Error(
      '--role web-ssr needs --edge-image <image>: the web-build identity of the two images is compared',
    );
  const unknown = (out.rules ?? []).filter((id) => !RULE_IDS.includes(id));
  if (unknown.length > 0) throw new Error(`unknown rule(s): ${unknown.join(', ')}`);
  if (out.image === undefined)
    throw new Error(
      'usage: prod-image-check <image> [--role <role>] [--edge-image <image>] [--expect-violations <n>] [--codes A,B] [--expect-path a,b]',
    );
  return out;
}

/** The web-build identity of an image: its label and the content id file (read with `docker cp`, no container is started). */
export async function readWebBuild(image) {
  const inspected = docker(['inspect', '--format', '{{json .Config}}', image]);
  if (inspected.status !== 0) throw new Error(`docker inspect ${image}: ${inspected.stderr.trim()}`);
  const label = JSON.parse(inspected.stdout).Labels?.[WEB_BUILD_LABEL];
  const name = `${PREFIX}-${process.pid}-peer`;
  const created = docker(['create', '--name', name, image]);
  if (created.status !== 0) throw new Error(`docker create ${image}: ${created.stderr.trim()}`);
  try {
    const child = spawn('docker', ['cp', `${name}:/${WEB_BUILD_ID_PATH}`, '-'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exited = new Promise((resolve) => child.on('close', resolve));
    let id;
    for await (const entry of readTar(child.stdout, () => true)) id = entry.content?.toString('utf8').trim();
    await exited;
    return { label, id };
  } finally {
    docker(['rm', '-f', name]);
  }
}

/** The real base image: pulled by its pinned digest when it is not on this machine (the one network access of the check; the digest makes it the same bytes everywhere). */
function realImage(reference) {
  let inspected = docker(['image', 'inspect', reference, '--format', '{{json .}}']);
  if (inspected.status !== 0) {
    const pulled = docker(['pull', '--quiet', reference]);
    if (pulled.status !== 0) throw new Error(`docker pull ${reference}: ${pulled.stderr.trim()}`);
    inspected = docker(['image', 'inspect', reference, '--format', '{{json .}}']);
    if (inspected.status !== 0)
      throw new Error(`docker image inspect ${reference}: ${inspected.stderr.trim()}`);
  }
  return JSON.parse(inspected.stdout);
}

/** sha256 of one file of an image, read with `docker cp` from a created (never started) container; `undefined` when the image has no such file. */
async function fileHashInImage(image, path) {
  const name = `${PREFIX}-${process.pid}-hash`;
  const created = docker(['create', '--name', name, image]);
  if (created.status !== 0) throw new Error(`docker create ${image}: ${created.stderr.trim()}`);
  try {
    const child = spawn('docker', ['cp', `${name}:/${path}`, '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise((resolve) => child.on('close', resolve));
    let hash;
    for await (const entry of readTar(child.stdout, () => true))
      if (entry.content !== undefined) hash = createHash('sha256').update(entry.content).digest('hex');
    await exited;
    return hash;
  } finally {
    docker(['rm', '-f', name]);
  }
}

export async function scanImage({ image, role, edgeImage }) {
  const pins = JSON.parse(readFileSync(join(ROOT, 'deploy/images/base-digests.json'), 'utf8'));
  const entries = JSON.parse(readFileSync(join(ROOT, 'deploy/images/image-entries.json'), 'utf8'));
  const entry = entries[role];
  if (entry === undefined) throw new Error(`role ${role} has no row in deploy/images/image-entries.json`);
  // a role states its base in image-entries.json only when it is not the common node-alpine one
  const pinnedBase = pins[entry.base ?? 'node-alpine'];
  if (pinnedBase === undefined) throw new Error(`base-digests.json has no ${entry.base}`);
  const baseImage = realImage(`node@${pinnedBase}`);
  const base = {
    layers: baseImage.RootFS.Layers,
    entrypoint: baseImage.Config.Entrypoint,
    env: baseImage.Config.Env,
  };
  const inspected = docker(['inspect', '--format', '{{json .}}', image]);
  if (inspected.status !== 0) throw new Error(`docker inspect ${image}: ${inspected.stderr.trim()}`);
  const described = JSON.parse(inspected.stdout);
  const violations = [
    ...checkConfig({
      config: described.Config,
      pinnedBase,
      role,
      pinnedCaddy: pins['caddy'],
      entry,
      base,
      layers: described.RootFS.Layers,
    }),
  ];
  if (role === 'edge') {
    const actual = await fileHashInImage(image, 'usr/bin/caddy');
    // the pinned caddy image is the reference, not the subject: a reference without its binary is a broken check (exit 3), never a violation of the image under test
    const expected = await fileHashInImage(`caddy@${pins['caddy']}`, 'usr/bin/caddy');
    if (expected === undefined)
      throw new Error(`usr/bin/caddy is not in the pinned caddy image caddy@${pins['caddy']}`);
    violations.push(...checkCaddyBinary({ actual, expected }));
  }
  const name = `${PREFIX}-${process.pid}`;
  const created = docker(['create', '--name', name, image]);
  if (created.status !== 0) throw new Error(`docker create ${image}: ${created.stderr.trim()}`);
  let files = 0;
  const paths = [];
  let webBuildId;
  try {
    const child = spawn('docker', ['export', name], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c.toString()));
    const exited = new Promise((resolve) => child.on('close', resolve));
    for await (const tarEntry of readTar(
      child.stdout,
      (path, _type, size) => needsContent(path) && size <= MAX_SCANNED_BYTES,
    )) {
      if (tarEntry.type === '5') continue;
      files += 1;
      paths.push(tarEntry.path);
      violations.push(...checkPath(tarEntry.path, role));
      violations.push(...checkSize({ path: tarEntry.path, size: tarEntry.size }));
      if (tarEntry.path.replace(/^\.?\//, '') === WEB_BUILD_ID_PATH)
        webBuildId = tarEntry.content?.toString('utf8').trim();
      if (tarEntry.content !== undefined) {
        const sha256 = createHash('sha256').update(tarEntry.content).digest('hex');
        violations.push(...checkContent({ role, path: tarEntry.path, sha256, content: tarEntry.content }));
      }
    }
    const code = await exited;
    if (code !== 0) throw new Error(`docker export ${name}: exit ${code} ${stderr.trim()}`);
  } finally {
    docker(['rm', '-f', name]);
  }
  violations.push(...checkOneShots({ entry, paths }));
  // what the merged filesystem above cannot show: key material that one layer added and a later one removed is still in the earlier layer
  violations.push(
    ...checkLayerResidue({
      layers: await readImageLayers({
        image,
        role,
        skip: sharedLayerCount(base.layers, described.RootFS.Layers),
        prefix: PREFIX,
      }),
    }),
  );
  if (role === 'web-ssr') {
    const label = described.Config.Labels?.[WEB_BUILD_LABEL];
    violations.push(
      ...checkWebBuildPair({ edge: await readWebBuild(edgeImage), ssr: { label, id: webBuildId } }),
    );
  }
  return { violations, files, pinnedBase };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { violations, files } = await scanImage(args);
  for (const v of violations) console.log(JSON.stringify({ image: args.image, ...v }));
  const found = new Set(violations.map((v) => v.code));
  const foundRules = new Set(violations.map((v) => v.rule));
  console.log(
    JSON.stringify({
      image: args.image,
      role: args.role,
      files,
      violations: violations.length,
      codes: [...found].sort(),
      rules: [...foundRules].sort(),
    }),
  );
  if (
    args.expect !== undefined ||
    args.codes !== undefined ||
    args.rules !== undefined ||
    args.paths !== undefined
  ) {
    const missing = (args.codes ?? []).filter((c) => !found.has(c));
    const missingRules = (args.rules ?? []).filter((r) => !foundRules.has(r));
    const missingPaths = (args.paths ?? []).filter(
      (needle) => !violations.some((v) => v.path.includes(needle)),
    );
    const enough = args.expect === undefined || violations.length >= args.expect;
    if (missing.length > 0 || missingRules.length > 0 || missingPaths.length > 0 || !enough) {
      console.error(
        `FAILING CONTROL DID NOT FAIL: missing codes [${missing.join(',')}], missing rules [${missingRules.join(',')}], missing paths [${missingPaths.join(',')}], violations ${violations.length} (expected >= ${args.expect ?? 0})`,
      );
      process.exit(1);
    }
    return;
  }
  process.exit(violations.length === 0 ? 0 : 1);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(3);
  });
}
