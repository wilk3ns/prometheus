#!/usr/bin/env node
/**
 * The one health script of the core, ops-api and web-ssr images (ruling P5b-4a): `GET /readyz` over TLS to the address the process is bound to, with the server name and the stack CA verified,
 * exactly as the edge verifies it. It never speaks plain HTTP and never skips verification: a health check that did either would pass against a listener that is not the service.
 *
 * Input (environment; none of it secret): `PROMETHEUS_SERVICE` (baked into the image: the name in the leaf's subjectAltName), the port variable of that service (`CORE_HTTP_PORT`, `OPS_API_HTTP_PORT`,
 * `WEB_SSR_HTTP_PORT`, each defaulted as the process defaults it), `HTTP_BIND_ADDRESS` (the address the process listens on; unset or a wildcard means the platform's own address, so loopback) and
 * `HEALTHCHECK_CA_FILE` (default `/run/prometheus/pki/stack-ca.pem`). Exit 0 when the answer is 200, 1 otherwise.
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const PORTS = {
  core: ['CORE_HTTP_PORT', '8787'],
  'ops-api': ['OPS_API_HTTP_PORT', '8788'],
  'web-ssr': ['WEB_SSR_HTTP_PORT', '7111'],
};

/** The address to connect to: the bound one, or loopback when the process listens on every address (the Azure profile). */
export function healthHost(bind) {
  const value = (bind ?? '').trim().replace(/^\[(.*)\]$/, '$1');
  if (isIP(value) === 0 || value === '0.0.0.0' || value === '::') return '127.0.0.1';
  return value;
}

export function probe(env = process.env) {
  return new Promise((resolve) => {
    const service = env.PROMETHEUS_SERVICE ?? '';
    const entry = PORTS[service];
    if (entry === undefined) return resolve(false);
    let ca;
    try {
      ca = readFileSync(env.HEALTHCHECK_CA_FILE ?? '/run/prometheus/pki/stack-ca.pem');
    } catch {
      return resolve(false);
    }
    const req = request(
      {
        host: healthHost(env.HTTP_BIND_ADDRESS),
        port: Number(env[entry[0]] ?? entry[1]),
        path: '/readyz',
        method: 'GET',
        servername: service,
        ca,
        minVersion: 'TLSv1.2',
        timeout: 2500,
        agent: false,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode === 200));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  probe().then((ok) => process.exit(ok ? 0 : 1));
}
