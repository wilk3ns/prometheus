// T7 M-A2: the apex edge in front of the SSR wiki for the browser specs (the real edge is Caddy, M-D1; it needs Docker). Every request
// is forwarded to the web-public SSR server (`node apps/web-public/dist/server/entry.mjs`, which also serves dist/client), and every
// response carries the apex headers of deploy/edge/matrix.mjs (local profile): the production CSP shape with the pinned hashes, so a
// server-rendered page is held to exactly the policy the edge sends. T8 P3 (ADR-S-T8-04): like the edge, it answers `/runtime-config.js`
// itself (support/runtime-config.ts LIVE), and substitutes the placeholder origins in the prerendered text files the SSR server serves from
// dist/client (the edge does it at start, ADR-S-T8-04); a server-rendered page arrives substituted by the SSR itself (PUBLIC_SITE_ORIGIN).
//   node --import tsx support/wiki-proxy.ts <port> <ssr-port>
import { createServer, request as forward } from 'node:http';
import { cspFor, MATRIX, permissionsPolicyFor } from '../../../deploy/edge/matrix.mjs';
import { STORAGE_PROBE_PATH } from './client-state.ts';
import { LIVE, runtimeConfigScript, substituted } from './runtime-config.ts';

const [portArg, upstreamArg] = process.argv.slice(2);
if (portArg === undefined || upstreamArg === undefined)
  throw new Error('usage: wiki-proxy.ts <port> <ssr-port>');

const EDGE_HEADERS = {
  'content-security-policy': cspFor('public', 'local'),
  'referrer-policy': MATRIX.public.referrerPolicy,
  'permissions-policy': permissionsPolicyFor('public', 'local'),
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

createServer((incoming, outgoing) => {
  // guard plumbing (support/client-state.ts): the inert same-origin document the guard reads storage from after a real unload, as the
  // edge answers it (deploy/edge Caddyfile `/__guard/storage-probe`)
  if (incoming.url === STORAGE_PROBE_PATH) {
    outgoing.writeHead(200, { ...EDGE_HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('guard');
    return;
  }
  if (incoming.url === '/runtime-config.js') {
    outgoing
      .writeHead(200, {
        ...EDGE_HEADERS,
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      })
      .end(runtimeConfigScript(LIVE));
    return;
  }
  if (incoming.method !== 'GET' && incoming.method !== 'HEAD') {
    outgoing.writeHead(405, { ...EDGE_HEADERS, allow: 'GET, HEAD' }).end();
    return;
  }
  const upstream = forward(
    {
      host: '127.0.0.1',
      port: Number(upstreamArg),
      method: incoming.method,
      path: incoming.url,
      headers: { accept: incoming.headers.accept ?? '*/*', 'accept-encoding': 'identity' },
    },
    (response) => {
      const type = response.headers['content-type'] ?? '';
      if (!/^(?:text\/|application\/(?:[a-z+.-]*\+)?xml)/i.test(type)) {
        outgoing.writeHead(response.statusCode ?? 502, { ...response.headers, ...EDGE_HEADERS });
        response.pipe(outgoing);
        return;
      }
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const body = substituted(Buffer.concat(chunks).toString('utf8'));
        const headers = { ...response.headers, ...EDGE_HEADERS };
        delete headers['content-length'];
        outgoing.writeHead(response.statusCode ?? 502, headers).end(body);
      });
    },
  );
  upstream.on(
    'error',
    () => outgoing.headersSent || outgoing.writeHead(502, EDGE_HEADERS).end('bad gateway'),
  );
  upstream.end();
}).listen(Number(portArg), '127.0.0.1');
