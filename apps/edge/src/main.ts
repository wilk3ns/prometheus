import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderEdgeCaddyfile } from './caddyfile.js';
import { EXIT_CRASHED, describeBootFailure } from './errors.js';
import { nodeFiles } from './files.js';
import { CERT_WARN_DAYS, readEdgePlan } from './plan.js';
import { prepareWebRoots, type CspPins } from './web-root.js';

/** Fixed places of the image (Dockerfile target `edge`); every one of them is either read-only code or a tmpfs the compose file mounts. */
const DIST = '/srv/dist';
const RUN = '/run/edge';
const CSP_DIR = '/app/csp';
const CADDY = '/usr/bin/caddy';
const STOP_GRACE_MS = 15_000;

async function loadPins(): Promise<CspPins> {
  const module = (await import(pathToFileURL(join(CSP_DIR, 'inline-hashes.mjs')).href)) as Omit<
    CspPins,
    'pinned'
  > & {
    pinnedHashes(): CspPins['pinned'];
  };
  return {
    pinned: module.pinnedHashes(),
    unpinnedInline: module.unpinnedInline,
    inlineHashes: module.inlineHashes,
  };
}

const log = (line: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ service: 'edge', ...line })}\n`);
};

async function main(): Promise<void> {
  const { plan, certDaysLeft } = readEdgePlan(process.env, nodeFiles, new Date(), {
    checkModes: process.platform !== 'win32',
  });
  if (certDaysLeft !== undefined && certDaysLeft < CERT_WARN_DAYS)
    log({ event: 'EDGE_CERT_EXPIRES_SOON', days: certDaysLeft });
  const pins = await loadPins();
  const roots = prepareWebRoots(
    { dist: { public: join(DIST, 'public'), app: join(DIST, 'app'), ops: join(DIST, 'ops') }, run: RUN },
    plan.runtime,
    pins,
  );
  const caddyfile = renderEdgeCaddyfile(plan, roots, pins);
  mkdirSync(RUN, { recursive: true });
  const file = join(RUN, 'Caddyfile');
  writeFileSync(file, caddyfile);
  chmodSync(file, 0o444);
  log({
    event: 'EDGE_STARTING',
    mode: plan.mode,
    vendorMode: plan.vendorMode,
    domain: plan.domain,
    publicPort: plan.publicPort,
  });

  const child = spawn(CADDY, ['run', '--config', file, '--adapter', 'caddyfile'], { stdio: 'inherit' });
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    stopping = true;
    child.kill(signal);
    setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS).unref();
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGTERM'));
  child.once('error', (error) => {
    log({ event: 'BOOT_FAILED', error: `${error.name}: ${error.message}` });
    process.exit(EXIT_CRASHED);
  });
  child.once('exit', (code) => process.exit(stopping ? 0 : (code ?? EXIT_CRASHED)));
}

main().catch((error: unknown) => {
  const { line, code } = describeBootFailure(error);
  process.stderr.write(`${JSON.stringify(line)}\n`);
  process.exit(code);
});
