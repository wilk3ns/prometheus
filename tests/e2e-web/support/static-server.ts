// Probe-only static server: serves one build directory with the per-origin CSP header (support/csp.ts), the pay./app. hardening headers
// and an optional SPA fallback. The real edge is Caddy (M-D1); this exists so P-1/P-2 run without the stack.
//   node --import tsx support/static-server.ts <dir> <port> <strict|astro-hashed|pay-prod> [spa]
// `pay-prod` (ADR-S-T7-21, the env-gated Stripe spec only) sends the pay. PRODUCTION CSP and Permissions-Policy from deploy/edge/matrix.mjs,
// less `upgrade-insecure-requests` (a TLS-only directive: this server is plain http on a loopback `.localhost` name, a secure context).
// T8 P3 (ADR-S-T8-04): like the edge, it answers `/runtime-config.js` (support/runtime-config.ts LIVE; `E2E_STRIPE_PUBLISHABLE_KEY` sets the
// key of the env-gated Stripe spec) and substitutes web-public's placeholder origins in every served .html/.xml/.txt. A spec swaps the file
// per page (`page.route`) for the rehearsal, missing and invalid cases.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { HTTPONLY_COOKIE_CONTROL_PATH, STORAGE_PROBE_PATH } from './client-state.ts';
import { cspFor, permissionsPolicyFor } from '../../../deploy/edge/matrix.mjs';
import { csp } from './csp.ts';
import { LIVE, runtimeConfigScript, substituted } from './runtime-config.ts';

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

const [dirArg, portArg, profileArg, spaArg, appArg] = process.argv.slice(2);
// T7 M-B1: the student app boots with `GET /api/v1/auth/session` (BUILDER R1 hardening). Its build is served here without a core, so the
// probe answers what core answers a browser without a session cookie: `{ "signed_in": false }` (contracts SessionProbeResponse). Every
// other API path stays a 404 the guard fails on.
const appSignedOut = appArg === 'app-signed-out';
// T7 M-C1: the back-office boots with `GET /api/v1/admin/me`; without an ops-api the probe answers what it answers a browser without the
// `__Host-ops_session` cookie: 401 UNAUTHENTICATED (an RFC 9457 problem).
const opsSignedOut = appArg === 'ops-signed-out';
if (
  dirArg === undefined ||
  portArg === undefined ||
  (profileArg !== 'strict' && profileArg !== 'astro-hashed' && profileArg !== 'pay-prod')
)
  throw new Error(
    'usage: static-server.ts <dir> <port> <strict|astro-hashed|pay-prod> [spa] [app-signed-out|ops-signed-out]',
  );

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
const stripeKey = process.env['E2E_STRIPE_PUBLISHABLE_KEY'];
const runtime = {
  ...LIVE,
  stripePublishableKey: stripeKey === undefined || stripeKey === '' ? null : stripeKey,
};
const RUNTIME_SCRIPT = runtimeConfigScript(runtime);
const SUBSTITUTED = new Set(['.html', '.xml', '.txt']);
const PRICE_QUOTE_PATH = '/api/v1/public/price-quote';
const priceQuotes = JSON.parse(
  readFileSync(new URL('./fixtures/price-quote.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;
const MIN_CART_PROBLEM = {
  type: 'about:blank',
  title: 'MIN_CART_2_APPS_115_EUR',
  status: 422,
  code: 'MIN_CART_2_APPS_115_EUR',
  trace_id: 'static-server',
};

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
  // T7 M-B1: the landing's price slots read `GET /api/v1/public/price-quote` (same origin). The public build is served here without a
  // core, so the three carts it asks for are answered from responses recorded from a real core (support/fixtures/price-quote.json,
  // `node --import tsx support/price-quote-record.ts`); any other cart is the core's own 422.
  if (opsSignedOut && path === '/api/v1/admin/me') {
    response.writeHead(401, { ...headers, 'Content-Type': 'application/problem+json' }).end(
      JSON.stringify({
        type: 'urn:prometheus:problem:unauthenticated',
        title: 'Authentication required',
        status: 401,
        code: 'UNAUTHENTICATED',
        trace_id: 'probe',
      }),
    );
    return;
  }
  if (appSignedOut && path === '/api/v1/auth/session') {
    response
      .writeHead(200, { ...headers, 'Content-Type': 'application/json' })
      .end(JSON.stringify({ signed_in: false }));
    return;
  }
  if (profileArg === 'astro-hashed' && path === PRICE_QUOTE_PATH) {
    const tiers = new URL(request.url ?? '/', 'http://probe').searchParams.get('tiers') ?? '';
    const recorded = priceQuotes[tiers];
    response
      .writeHead(recorded === undefined ? 422 : 200, { ...headers, 'Content-Type': 'application/json' })
      .end(JSON.stringify(recorded ?? MIN_CART_PROBLEM));
    return;
  }
  if (path === '/runtime-config.js') {
    response
      .writeHead(200, { ...headers, 'Content-Type': 'text/javascript; charset=utf-8' })
      .end(RUNTIME_SCRIPT);
    return;
  }
  if (file === null) {
    response.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
    return;
  }
  const type = TYPES[extname(file)] ?? 'application/octet-stream';
  response
    .writeHead(200, { ...headers, 'Content-Type': type })
    .end(
      SUBSTITUTED.has(extname(file)) ? substituted(readFileSync(file, 'utf8'), runtime) : readFileSync(file),
    );
}).listen(Number(portArg), '127.0.0.1');
