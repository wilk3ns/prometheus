// Runs inside a container of the test network so the edge sees a known peer address. Reads a JSON array of requests on stdin, writes a JSON array of results on stdout. Never follows a redirect.
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import http from 'node:http';
import https from 'node:https';

const ca = readFileSync('/certs/stack-ca.pem');
const specs = JSON.parse(readFileSync(0, 'utf8'));

const one = (s) =>
  new Promise((resolve) => {
    const secure = s.tls !== false;
    const lib = secure ? https : http;
    const body = s.bodyBytes === undefined ? undefined : Buffer.alloc(s.bodyBytes, 97);
    const req = lib.request(
      {
        host: s.target,
        port: s.port ?? (secure ? 8443 : 8080),
        path: s.path ?? '/',
        method: s.method ?? 'GET',
        headers: {
          host: s.host,
          ...(s.headers ?? {}),
          ...(body ? { 'content-length': String(body.length) } : {}),
        },
        ...(secure ? { ca, servername: s.sni ?? s.host, checkServerIdentity: () => undefined } : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8').slice(0, 20000),
          }),
        );
      },
    );
    // a 101 is no response: the request emits `upgrade` and the tunnel is open; the test only needs to know that it opened
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, headers: res.headers, body: '', upgraded: true });
    });
    req.on('error', (e) => resolve({ error: `${e.code ?? ''} ${e.message}` }));
    req.end(body);
  });

const out = [];
for (const s of specs) out.push(await one(s));
process.stdout.write(JSON.stringify(out));
