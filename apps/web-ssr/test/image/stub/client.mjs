// Runs inside a container of the test network so the services see a known peer. Reads a JSON array of requests on stdin, writes a JSON array of results on stdout; never follows a redirect.
// { url, method?, headers?, servername?, ca?: false } : https requests verify the server name (servername, else the URL host) against the stack CA at /run/prometheus/pki/stack-ca.pem; `ca: false` trusts nothing.
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
import http from 'node:http';
import https from 'node:https';

const ca = readFileSync('/run/prometheus/pki/stack-ca.pem');
const specs = JSON.parse(readFileSync(0, 'utf8'));

const one = (spec) =>
  new Promise((resolve) => {
    const url = new URL(spec.url);
    const secure = url.protocol === 'https:';
    const req = (secure ? https : http).request(
      {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: spec.method ?? 'GET',
        headers: spec.headers ?? {},
        agent: false,
        timeout: 20000,
        ...(secure
          ? { ca: spec.ca === false ? undefined : ca, servername: spec.servername ?? url.hostname }
          : {}),
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ error: `${e.code ?? ''} ${e.message}` }));
    req.end(spec.body);
  });

const out = [];
for (const spec of specs) out.push(await one(spec));
process.stdout.write(JSON.stringify(out));
