// Probe-only static server: serves one build directory with the per-origin CSP header (support/csp.ts), the pay./app. hardening headers
// and an optional SPA fallback. The real edge is Caddy (M-D1); this exists so P-1/P-2 run without the stack.
//   node --import tsx support/static-server.ts <dir> <port> <strict|astro-hashed|pay-prod> [spa]
// `pay-prod` (ADR-S-T7-21, the env-gated Stripe spec only) sends the pay. PRODUCTION CSP and Permissions-Policy from deploy/edge/matrix.mjs,
// less `upgrade-insecure-requests` (a TLS-only directive: this server is plain http on a loopback `.localhost` name, a secure context).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { HTTPONLY_COOKIE_CONTROL_PATH, STORAGE_PROBE_PATH } from './client-state.ts';
import { cspFor, permissionsPolicyFor } from '../../../deploy/edge/matrix.mjs';
import { csp } from './csp.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

const [dirArg, portArg, profileArg, spaArg] = process.argv.slice(2);
if (
  dirArg === undefined ||
  portArg === undefined ||
  (profileArg !== 'strict' && profileArg !== 'astro-hashed' && profileArg !== 'pay-prod')
)
  throw new Error('usage: static-server.ts <dir> <port> <strict|astro-hashed|pay-prod> [spa]');

// files are read per request: the P-2 negative-control server may start while the probe build is still being written
const root = resolve(dirArg);
const policy =
  profileArg === 'pay-prod'
    ? cspFor('pay', 'prod')
        .split('; ')
        .filter((directive) => directive !== 'upgrade-insecure-requests')
        .join('; ')
    : csp(profileArg);
const permissions =
  profileArg === 'pay-prod' ? { 'Permissions-Policy': permissionsPolicyFor('pay', 'prod') } : {};
const spa = spaArg === 'spa';

function resolveFile(urlPath: string): string | null {
  const target = normalize(join(root, decodeURIComponent(urlPath)));
  if (target !== root && !target.startsWith(root + sep)) return null; // path traversal
  if (existsSync(target) && statSync(target).isDirectory())
    return existsSync(join(target, 'index.html')) ? join(target, 'index.html') : null;
  if (existsSync(target)) return target;
  return null;
}

createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://probe').pathname;
  const file = resolveFile(path) ?? (spa && extname(path) === '' ? join(root, 'index.html') : null);
  const headers = {
    'Content-Security-Policy': policy,
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...permissions,
  };
  // guard plumbing (support/client-state.ts): an inert same-origin document to read storage from after a real unload, and the
  // HttpOnly Set-Cookie the guard's failing control needs
  if (path === STORAGE_PROBE_PATH || path === HTTPONLY_COOKIE_CONTROL_PATH) {
    const cookie =
      path === HTTPONLY_COOKIE_CONTROL_PATH
        ? { 'Set-Cookie': 'guard_control=1; HttpOnly; Path=/; SameSite=Strict' }
        : {};
    response
      .writeHead(200, { ...headers, ...cookie, 'Content-Type': 'text/plain; charset=utf-8' })
      .end('guard');
    return;
  }
  if (file === null) {
    response.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }
  response
    .writeHead(200, { ...headers, 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' })
    .end(readFileSync(file));
}).listen(Number(portArg), '127.0.0.1');
