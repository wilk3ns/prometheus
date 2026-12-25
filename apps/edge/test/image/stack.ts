import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { servedHosts } from '@prometheus/edge-render/matrix.mjs';
import { createPki } from '../support/pki.js';
import {
  docker,
  dockerRun,
  hostPath,
  PREFIX,
  removeContainer,
  removeNetwork,
  removeVolume,
} from './docker.js';

/** The image under test: built by `docker build --target edge` (CI job prod-images, or by hand); its tag is the one input. */
export const IMAGE = process.env['EDGE_IMAGE'] ?? `${PREFIX}/edge:p5b3`;
/** The one image the stubs and the client run on: the base the edge image itself is built on (already local wherever the edge image was built). */
const NODE_IMAGE = 'node:24-alpine';
const HERE = dirname(fileURLToPath(import.meta.url));

export const NET = `${PREFIX}-net`;
export const SUBNET = '10.250.93.0/24';
export const DOMAIN_LOCAL = 'prometheusedu.localhost';
export const DOMAIN_EU = 'prometheusedu.eu';
const VOLUME = `${PREFIX}-pki`;
const UID = 10013;

export interface Wire {
  status?: number;
  /** the upstream answered 101 and the tunnel opened (the client closes it at once) */
  upgraded?: boolean;
  headers?: Record<string, string | string[]>;
  body?: string;
  error?: string;
}
export interface Spec {
  target: string;
  host: string;
  path?: string;
  method?: string;
  /** an array value is sent as repeated header lines (two `Connection` fields) */
  headers?: Record<string, string | string[]>;
  tls?: boolean;
  port?: number;
  bodyBytes?: number;
  sni?: string;
}
/** What a stub saw. */
export interface Seen {
  port: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  bytes: number;
  peer: string;
  /** the edge's own source port: the same value on two requests means one upstream connection (keep-alive) */
  peerPort: number;
}
export const seen = (wire: Wire): Seen => JSON.parse(wire.body ?? '{}') as Seen;

export interface EdgeOptions {
  name: string;
  env: Record<string, string>;
  publish?: number;
  extra?: readonly string[];
  /** replaces the container entry (used to run a mutated Caddyfile with the image's own caddy) */
  entrypoint?: readonly string[];
}

/** The Azure account the azure edge stands in front of: the stub answers under this name, on 443. */
export const AZURE_BLOB_HOST = 'promvault.blob.core.windows.net';

export class Stack {
  readonly work = mkdtempSync(join(tmpdir(), 'edge-image-'));
  private readonly containers: string[] = [];
  clientIp = '';

  /** network, certificates in a volume owned by the service user, stub upstreams and the in-network client */
  up(): void {
    this.down();
    const pki = createPki(join(this.work, 'pki'), 'stack');
    const other = createPki(join(this.work, 'pki'), 'rogue');
    const names = [...servedHosts(DOMAIN_LOCAL), ...servedHosts(DOMAIN_EU)];
    const edge = pki.leaf('edge', names);
    const upstream = pki.leaf('upstream', ['core', 'ops-api', 'web-ssr', 'minio', AZURE_BLOB_HOST]);
    const rogue = other.leaf('rogue', ['bad-upstream']);
    const out = join(this.work, 'in');
    mkdirSync(join(out, 'secrets'), { recursive: true });
    mkdirSync(join(out, 'pki'));
    mkdirSync(join(out, 'upstream'));
    mkdirSync(join(out, 'rogue'));
    const copy = (from: string, to: string): void => writeFileSync(join(out, to), readFileSync(from));
    copy(edge.cert, 'secrets/edge_tls_cert.pem');
    copy(edge.key, 'secrets/edge_tls_key.pem');
    copy(pki.caPem, 'pki/stack-ca.pem');
    copy(upstream.cert, 'upstream/cert.pem');
    copy(upstream.key, 'upstream/key.pem');
    copy(rogue.cert, 'rogue/cert.pem');
    copy(rogue.key, 'rogue/key.pem');
    docker(['network', 'create', '--subnet', SUBNET, NET]);
    docker(['volume', 'create', VOLUME]);
    docker([
      'run',
      '--rm',
      '-v',
      `${VOLUME}:/run/prometheus`,
      '-v',
      `${hostPath(out)}:/in:ro`,
      '--entrypoint',
      'sh',
      NODE_IMAGE,
      '-c',
      `cp -r /in/secrets /in/pki /run/prometheus/ && chmod 0755 /run/prometheus/secrets /run/prometheus/pki && chmod 0444 /run/prometheus/secrets/edge_tls_cert.pem /run/prometheus/pki/stack-ca.pem && chown ${UID}:${UID} /run/prometheus/secrets/edge_tls_key.pem && chmod 0400 /run/prometheus/secrets/edge_tls_key.pem`,
    ]);
    const stub = (name: string, alias: string, dir: string, ports: string): void => {
      this.containers.push(name);
      docker([
        'run',
        '-d',
        '--name',
        name,
        '--network',
        NET,
        '--network-alias',
        alias,
        ...(alias === 'core'
          ? ['ops-api', 'web-ssr', 'minio', AZURE_BLOB_HOST].flatMap((n) => ['--network-alias', n])
          : []),
        '-v',
        `${hostPath(join(out, dir))}:/certs:ro`,
        '-v',
        `${hostPath(join(HERE, 'stub'))}:/stub:ro`,
        '--entrypoint',
        'node',
        NODE_IMAGE,
        '/stub/echo.mjs',
        ...ports.split(' '),
      ]);
    };
    stub(`${PREFIX}-stub`, 'core', 'upstream', '8787 8788 7111 9000 443');
    stub(`${PREFIX}-rogue`, 'bad-upstream', 'rogue', '8787');
    const client = `${PREFIX}-client`;
    this.containers.push(client);
    docker([
      'run',
      '-d',
      '--name',
      client,
      '--network',
      NET,
      '-v',
      `${hostPath(join(out, 'pki'))}:/certs:ro`,
      '-v',
      `${hostPath(join(HERE, 'stub'))}:/stub:ro`,
      '--entrypoint',
      'sleep',
      NODE_IMAGE,
      '3600',
    ]);
    this.clientIp = docker([
      'inspect',
      client,
      '--format',
      `{{(index .NetworkSettings.Networks "${NET}").IPAddress}}`,
    ]).trim();
  }

  /** the shared environment block, as compose will supply it */
  static env(over: Record<string, string>): Record<string, string> {
    return {
      INFRA_PROFILE: 'self-hosted',
      VENDOR_MODE: 'rehearsal',
      EDGE_MODE: 'localhost',
      PUBLIC_BASE_DOMAIN: DOMAIN_LOCAL,
      EDGE_BIND_ADDRESS: '127.0.0.1',
      TURNSTILE: 'disabled',
      ...over,
    };
  }

  static readonly LIVE = {
    VENDOR_MODE: 'live',
    EDGE_MODE: 'cloudflare',
    PUBLIC_BASE_DOMAIN: DOMAIN_EU,
    EDGE_BIND_ADDRESS: '',
    TURNSTILE: 'enabled',
    TURNSTILE_SITE_KEY: '0x4AAAAAAAexample',
    IMPRINT_REGISTRY_CODE: '12345678',
    IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
    IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
  } as const;

  /** The azure edge verifies the account with the SYSTEM roots, so the test's CA takes their place (Go reads SSL_CERT_FILE). */
  static readonly AZURE_ROOTS = { SSL_CERT_FILE: '/run/prometheus/pki/stack-ca.pem' };

  /** The azure profile in front of the stub account. */
  static readonly AZURE = {
    ...Stack.LIVE,
    INFRA_PROFILE: 'azure',
    EDGE_TRUSTED_PROXY_CIDRS: SUBNET,
    EDGE_UPSTREAM_BLOB: `https://${AZURE_BLOB_HOST}:443`,
    ...Stack.AZURE_ROOTS,
  } as const;

  private runArgs(o: EdgeOptions, detach: boolean): string[] {
    const envArgs = Object.entries(o.env)
      .filter(([, v]) => v !== '')
      .flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    return [
      'run',
      ...(detach ? ['-d'] : ['--rm']),
      '--name',
      o.name,
      '--network',
      NET,
      '--read-only',
      '--tmpfs',
      `/run/edge:uid=${UID},gid=${UID},mode=0700`,
      '--tmpfs',
      `/data:uid=${UID},gid=${UID}`,
      '--tmpfs',
      `/config:uid=${UID},gid=${UID}`,
      '--tmpfs',
      '/tmp',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '-v',
      `${VOLUME}:/run/prometheus:ro`,
      ...(o.publish ? ['-p', `127.0.0.1:${o.publish}:8443`] : []),
      ...envArgs,
      ...(o.extra ?? []),
      ...(o.entrypoint ? ['--entrypoint', o.entrypoint[0] ?? 'caddy'] : []),
      IMAGE,
      ...(o.entrypoint?.slice(1) ?? []),
    ];
  }

  /** start an edge and wait until it is healthy (the image's own loopback health listener) */
  start(o: EdgeOptions): void {
    removeContainer(o.name);
    this.containers.push(o.name);
    docker(this.runArgs(o, true));
    const deadline = Date.now() + 40_000;
    for (;;) {
      const r = dockerRun([
        'exec',
        o.name,
        'node',
        '-e',
        "fetch('http://127.0.0.1:2020/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))",
      ]);
      if (r.status === 0) return;
      const state = docker(['inspect', o.name, '--format', '{{.State.Status}}']).trim();
      if (state !== 'running') throw new Error(`edge ${o.name} stopped: ${docker(['logs', o.name])}`);
      if (Date.now() > deadline) throw new Error(`edge ${o.name} not healthy: ${docker(['logs', o.name])}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }

  /** run the image to completion (a start that must be refused) */
  runOnce(o: EdgeOptions): { status: number; stderr: string } {
    removeContainer(o.name);
    const r = dockerRun(this.runArgs(o, false));
    return { status: r.status, stderr: r.stderr };
  }

  /** send the requests from inside the network, from the client container */
  send(specs: readonly Spec[]): Wire[] {
    return JSON.parse(
      docker(['exec', '-i', `${PREFIX}-client`, 'node', '/stub/client.mjs'], JSON.stringify(specs)),
    ) as Wire[];
  }

  rendered(edge: string): string {
    return docker(['exec', edge, 'cat', '/run/edge/Caddyfile']);
  }

  /** the same image's own caddy, running a Caddyfile the test mutated (the failing control of a rule) */
  mutant(name: string, caddyfile: string, publish?: number, env: Record<string, string> = {}): void {
    const dir = join(this.work, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'Caddyfile'), caddyfile);
    this.start({
      name,
      env,
      ...(publish === undefined ? {} : { publish }),
      extra: ['-v', `${hostPath(dir)}:/mutant:ro`],
      entrypoint: ['caddy', 'run', '--config', '/mutant/Caddyfile', '--adapter', 'caddyfile'],
    });
  }

  logs(name: string): string {
    const r = dockerRun(['logs', name]);
    return `${r.stdout}${r.stderr}`;
  }

  down(): void {
    for (const name of [...this.containers, `${PREFIX}-stub`, `${PREFIX}-rogue`, `${PREFIX}-client`])
      removeContainer(name);
    this.containers.length = 0;
    removeNetwork(NET);
    removeVolume(VOLUME);
  }

  dispose(): void {
    this.down();
    rmSync(this.work, { recursive: true, force: true });
  }
}
