#!/usr/bin/env node
/**
 * `pnpm prod-image-check <image> [--role core|ops-api|migrate|edge|web-ssr|curator|clamd-guard] [--edge-image <image>] [--expect-violations <n>] [--codes <A,B,...>] [--expect-path <substring,...>]`
 * (ADR-S-T8-03). For the image: `docker inspect` for its config, `docker create` + `docker export` for its files, then the rules of `prod-image-rules.mjs`.
 * Exit 0: no violation. Exit 1: violations (each printed as one JSON line with its code). Exit 3: the check itself failed (docker error, unreadable tar).
 * `--expect-violations <n>` / `--codes A,B` / `--all-codes` (every code a role-independent scan raises) / `--expect-path a,b` invert the check for the FAILING CONTROL: exit 0 only if at least n violations were found / EVERY listed code was reported / EVERY listed substring is in the path of some violation.
 * `--role web-ssr` needs `--edge-image <image>`: the label and the content id (`/app/web-build.id`) of the two web images must be equal (IMAGE_WEB_BUILD_MISMATCH).
 * The containers are named `<prefix>-<pid>` (prefix `prometheus-probe-imgcheck`, or `PROD_IMAGE_CHECK_PREFIX`) and removed by that exact name; nothing else on the host is touched.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODES,
  ROLE_ONLY_CODES,
  WEB_BUILD_ID_PATH,
  WEB_BUILD_LABEL,
  checkConfig,
  checkContent,
  checkPath,
  checkWebBuildPair,
  needsContent,
} from './prod-image-rules.mjs';
import { readTar } from './tar-stream.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_SCANNED_BYTES = 16 * 1024 * 1024;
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
    paths: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--role') out.role = argv[++i];
    else if (a === '--edge-image') out.edgeImage = argv[++i];
    else if (a === '--expect-violations') out.expect = Number(argv[++i]);
    else if (a === '--all-codes') out.codes = CODES.filter((code) => !ROLE_ONLY_CODES.includes(code));
    else if (a === '--expect-path') out.paths = String(argv[++i]).split(',').filter(Boolean);
    else if (a === '--codes') out.codes = String(argv[++i]).split(',').filter(Boolean);
    else if (out.image === undefined && !a.startsWith('--')) out.image = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.role === 'web-ssr' && out.edgeImage === undefined)
    throw new Error(
      '--role web-ssr needs --edge-image <image>: the web-build identity of the two images is compared',
    );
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

export async function scanImage({ image, role, edgeImage }) {
  const pins = JSON.parse(readFileSync(join(ROOT, 'deploy/images/base-digests.json'), 'utf8'));
  const pinnedBase = pins['node-alpine'];
  const inspected = docker(['inspect', '--format', '{{json .Config}}', image]);
  if (inspected.status !== 0) throw new Error(`docker inspect ${image}: ${inspected.stderr.trim()}`);
  const violations = [
    ...checkConfig({ config: JSON.parse(inspected.stdout), pinnedBase, role, pinnedCaddy: pins['caddy'] }),
  ];
  const name = `${PREFIX}-${process.pid}`;
  const created = docker(['create', '--name', name, image]);
  if (created.status !== 0) throw new Error(`docker create ${image}: ${created.stderr.trim()}`);
  let files = 0;
  let webBuildId;
  try {
    const child = spawn('docker', ['export', name], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c.toString()));
    const exited = new Promise((resolve) => child.on('close', resolve));
    for await (const entry of readTar(
      child.stdout,
      (path, _type, size) => needsContent(path) && size <= MAX_SCANNED_BYTES,
    )) {
      if (entry.type === '5') continue;
      files += 1;
      violations.push(...checkPath(entry.path, role));
      if (entry.path.replace(/^\.?\//, '') === WEB_BUILD_ID_PATH)
        webBuildId = entry.content?.toString('utf8').trim();
      if (entry.content !== undefined) {
        const sha256 = createHash('sha256').update(entry.content).digest('hex');
        violations.push(...checkContent({ role, path: entry.path, sha256, content: entry.content }));
      }
    }
    const code = await exited;
    if (code !== 0) throw new Error(`docker export ${name}: exit ${code} ${stderr.trim()}`);
  } finally {
    docker(['rm', '-f', name]);
  }
  if (role === 'web-ssr') {
    const label = JSON.parse(inspected.stdout).Labels?.[WEB_BUILD_LABEL];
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
  console.log(
    JSON.stringify({
      image: args.image,
      role: args.role,
      files,
      violations: violations.length,
      codes: [...found].sort(),
    }),
  );
  if (args.expect !== undefined || args.codes !== undefined || args.paths !== undefined) {
    const missing = (args.codes ?? []).filter((c) => !found.has(c));
    const missingPaths = (args.paths ?? []).filter(
      (needle) => !violations.some((v) => v.path.includes(needle)),
    );
    const enough = args.expect === undefined || violations.length >= args.expect;
    if (missing.length > 0 || missingPaths.length > 0 || !enough) {
      console.error(
        `FAILING CONTROL DID NOT FAIL: missing codes [${missing.join(',')}], missing paths [${missingPaths.join(',')}], violations ${violations.length} (expected >= ${args.expect ?? 0})`,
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
