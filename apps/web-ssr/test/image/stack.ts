import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPki, type Pki } from '../../../../packages/serve/test/support/pki.js';
import {
  docker,
  dockerRun,
  hostPath,
  PREFIX,
  removeContainer,
  removeNetwork,
  removeVolume,
} from './docker.js';

/**
 * The throwaway world of the listener image tests: a network with fixed addresses, one volume holding the stack CA and every service's leaf (owned by the service's uid, mode 0400), and the REAL
 * images (core, ops-api, web-ssr, edge) built by `docker build --target <name>`. core and ops-api run a test listener (`harness/listener.mjs`) because the real entries need a database; web-ssr and the
 * edge run as shipped.
 */
export const IMAGES = {
  core: process.env['CORE_IMAGE'] ?? `${PREFIX}/core:p5b4a`,
  'ops-api': process.env['OPS_API_IMAGE'] ?? `${PREFIX}/ops-api:p5b4a`,
  edge: process.env['EDGE_IMAGE'] ?? `${PREFIX}/edge:p5b4a`,
  'web-ssr': process.env['WEB_SSR_IMAGE'] ?? `${PREFIX}/web-ssr:p5b4a`,
} as const;
export type Service = keyof typeof IMAGES;
const UID: Record<Service, number> = { core: 10010, 'ops-api': 10011, edge: 10013, 'web-ssr': 10015 };

const NODE_IMAGE = 'node:24-alpine';
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..', '..');
export const NET = `${PREFIX}-net`;
export const VOLUME = `${PREFIX}-vol`;
export const SUBNET = '10.250.94.0/24';
export const DOMAIN = 'prometheusedu.localhost';
export const PUBLIC_PORT = 8443;
export const SITE = `https://${DOMAIN}:${String(PUBLIC_PORT)}`;
export const HOSTS = ['', 'app.', 'pay.', 'ops.', 'hooks.', 'blob.', 'www.'].map((p) => `${p}${DOMAIN}`);
export const ip = (last: number): string => `10.250.94.${String(last)}`;

export interface Wire {
  status?: number;
  headers?: Record<string, string | string[]>;
  body?: string;
  error?: string;
}
export interface Spec {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  servername?: string;
  ca?: false;
  body?: string;
}

/** One leaf to issue: which CA signs it, the name in its subjectAltName and the service whose uid owns the files. */
interface Leaf {
  readonly dir: string;
  readonly owner: Service;
  readonly signer: 'stack' | 'rogue';
  readonly dns: readonly string[];
  /** The file names inside `secrets/<dir>`. */
  readonly files?: { readonly cert: string; readonly key: string };
}

export class Stack {
  readonly work = mkdtempSync(join(tmpdir(), 'p5b4a-'));
  private readonly containers: string[] = [];
  private pki!: Pki;
  private rogue!: Pki;

  /** Issues every leaf, fills the volume (uid-owned, 0400), creates the network and the client. */
  up(leaves: readonly Leaf[]): void {
    this.down();
    const out = join(this.work, 'in');
    mkdirSync(out, { recursive: true });
    this.pki = createPki(join(this.work, 'pki'), 'stack');
    this.rogue = createPki(join(this.work, 'pki'), 'rogue');
    writeFileSync(join(out, 'stack-ca.pem'), readFileSync(this.pki.caPem));
    writeFileSync(join(out, 'rogue-ca.pem'), readFileSync(this.rogue.caPem));
    const script: string[] = [
      'set -e',
      'mkdir -p /vol/pki /vol/secrets',
      'cp /in/stack-ca.pem /vol/pki/stack-ca.pem && cp /in/rogue-ca.pem /vol/pki/rogue-ca.pem',
      'chmod 0755 /vol /vol/pki /vol/secrets && chmod 0444 /vol/pki/stack-ca.pem /vol/pki/rogue-ca.pem',
    ];
    leaves.forEach((leaf, index) => {
      const issued = (leaf.signer === 'stack' ? this.pki : this.rogue).leaf(
        `l${String(index)}`,
        [...leaf.dns],
        2,
      );
      const certName = leaf.files?.cert ?? 'http_tls_cert_pem';
      const keyName = leaf.files?.key ?? 'http_tls_key_pem';
      writeFileSync(join(out, `l${String(index)}.cert`), readFileSync(issued.cert));
      writeFileSync(join(out, `l${String(index)}.key`), readFileSync(issued.key));
      const uid = UID[leaf.owner];
      const dir = `/vol/secrets/${leaf.dir}`;
      script.push(
        `mkdir -p ${dir} && chmod 0755 ${dir}`,
        `cp /in/l${String(index)}.cert ${dir}/${certName} && cp /in/l${String(index)}.key ${dir}/${keyName}`,
        `chown ${String(uid)}:${String(uid)} ${dir}/${certName} ${dir}/${keyName} && chmod 0400 ${dir}/${certName} ${dir}/${keyName}`,
      );
    });
    docker(['network', 'create', '--subnet', SUBNET, NET]);
    docker(['volume', 'create', VOLUME]);
    docker([
      'run',
      '--rm',
      '-v',
      `${VOLUME}:/vol`,
      '-v',
      `${hostPath(out)}:/in:ro`,
      '--entrypoint',
      'sh',
      NODE_IMAGE,
      '-c',
      script.join('\n'),
    ]);
    const client = `${PREFIX}-client`;
    this.containers.push(client);
    docker([
      'run',
      '-d',
      '--name',
      client,
      '--network',
      NET,
      '--ip',
      ip(30),
      '-v',
      `${VOLUME}:/run/prometheus:ro`,
      '-v',
      `${hostPath(join(HERE, 'stub'))}:/stub:ro`,
      '--entrypoint',
      'sleep',
      NODE_IMAGE,
      '3600',
    ]);
  }

  private baseArgs(
    name: string,
    last: number,
    aliases: readonly string[],
    extraTmpfs: readonly string[],
  ): string[] {
    return [
      '--name',
      name,
      '--network',
      NET,
      '--ip',
      ip(last),
      ...aliases.flatMap((a) => ['--network-alias', a]),
      '--read-only',
      '--tmpfs',
      '/tmp',
      ...extraTmpfs.flatMap((t) => ['--tmpfs', t]),
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '-v',
      `${VOLUME}:/run/prometheus:ro`,
    ];
  }

  /** A test listener inside the image of `service` (its own serve package and secrets reader, a stub app). */
  harness(o: {
    name: string;
    service: Service;
    last: number;
    alias: string;
    secrets: string;
    /** The name the process validates its leaf for (what `productionListener` is given). */
    serviceName: string;
    port: number;
    bind?: string;
    wiki?: boolean;
    /** Run to completion (a start that must be refused) and return what the process said. */
    once?: boolean;
  }): { status: number; stderr: string } {
    removeContainer(o.name);
    if (o.once !== true) this.containers.push(o.name);
    const result = (o.once === true ? dockerRun : docker)([
      'run',
      ...(o.once === true ? ['--rm'] : ['-d', '--health-interval', '2s', '--health-start-period', '1s']),
      ...this.baseArgs(o.name, o.last, [o.alias], []),
      '-v',
      `${hostPath(join(HERE, 'harness'))}:/harness:ro`,
      '-v',
      `${hostPath(join(REPO, 'tests', 'e2e-web', 'support', 'fixtures', 'wiki-api.json'))}:/fixtures/wiki-api.json:ro`,
      '-e',
      `SERVICE_NAME=${o.serviceName}`,
      '-e',
      `SECRETS_DIR=/run/prometheus/secrets/${o.secrets}`,
      '-e',
      `HTTP_BIND_ADDRESS=${o.bind ?? ip(o.last)}`,
      '-e',
      `PORT=${String(o.port)}`,
      ...(o.wiki === true ? ['-e', 'WIKI_FIXTURE=/fixtures/wiki-api.json'] : []),
      '--entrypoint',
      'node',
      IMAGES[o.service],
      '/harness/listener.mjs',
    ]);
    if (typeof result !== 'string') return { status: result.status, stderr: result.stderr };
    this.waitListening(o.name);
    return { status: 0, stderr: '' };
  }

  /** The real web-ssr image; `env` completes or breaks its configuration. */
  webSsr(o: {
    name: string;
    last: number;
    alias: string;
    env: Record<string, string>;
    detach?: boolean;
    /** replaces the image's entry (the stock Astro server control) */
    entrypoint?: readonly string[];
    extra?: readonly string[];
  }): {
    status: number;
    stdout: string;
    stderr: string;
  } {
    removeContainer(o.name);
    const args = [
      'run',
      ...(o.detach === false ? ['--rm'] : ['-d', '--health-interval', '2s', '--health-start-period', '1s']),
      ...this.baseArgs(o.name, o.last, [o.alias], []),
      '--memory',
      '256m',
      ...Object.entries(o.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      ...(o.extra ?? []),
      ...(o.entrypoint === undefined ? [] : ['--entrypoint', o.entrypoint[0] ?? 'node']),
      IMAGES['web-ssr'],
      ...(o.entrypoint?.slice(1) ?? []),
    ];
    if (o.detach === false) return dockerRun(args);
    this.containers.push(o.name);
    docker(args);
    return { status: 0, stdout: '', stderr: '' };
  }

  /** The real edge image in front of the given upstreams. */
  edge(o: { name: string; last: number; upstreams?: Record<string, string> }): void {
    removeContainer(o.name);
    this.containers.push(o.name);
    const uid = UID.edge;
    const env: Record<string, string> = {
      INFRA_PROFILE: 'self-hosted',
      VENDOR_MODE: 'rehearsal',
      EDGE_MODE: 'localhost',
      PUBLIC_BASE_DOMAIN: DOMAIN,
      EDGE_BIND_ADDRESS: '127.0.0.1',
      EDGE_PUBLIC_HTTPS_PORT: String(PUBLIC_PORT),
      TURNSTILE: 'disabled',
      ...(o.upstreams ?? {}),
    };
    docker([
      'run',
      '-d',
      ...this.baseArgs(
        o.name,
        o.last,
        [],
        [
          `/run/edge:uid=${String(uid)},gid=${String(uid)},mode=0700`,
          `/data:uid=${String(uid)},gid=${String(uid)}`,
          `/config:uid=${String(uid)},gid=${String(uid)}`,
        ],
      ),
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      IMAGES.edge,
    ]);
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
      if (docker(['inspect', o.name, '--format', '{{.State.Status}}']).trim() !== 'running')
        throw new Error(`edge ${o.name} stopped: ${this.logs(o.name)}`);
      if (Date.now() > deadline) throw new Error(`edge ${o.name} not healthy: ${this.logs(o.name)}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }
  }

  private waitListening(name: string): void {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (this.logs(name).includes('"LISTENING"')) return;
      if (docker(['inspect', name, '--format', '{{.State.Status}}']).trim() !== 'running')
        throw new Error(`${name} stopped: ${this.logs(name)}`);
      if (Date.now() > deadline) throw new Error(`${name} never listened: ${this.logs(name)}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }

  /** Waits until docker's own health check (the image's script) reports `healthy`. */
  waitHealthy(name: string, ms = 40_000): string {
    const deadline = Date.now() + ms;
    for (;;) {
      const state = docker(['inspect', name, '--format', '{{.State.Health.Status}}']).trim();
      if (state === 'healthy' || state === 'unhealthy' || Date.now() > deadline) return state;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }

  /** Requests from inside the network (the client container), in order. */
  send(specs: readonly Spec[]): Wire[] {
    return JSON.parse(
      docker(['exec', '-i', `${PREFIX}-client`, 'node', '/stub/client.mjs'], JSON.stringify(specs)),
    ) as Wire[];
  }

  logs(name: string): string {
    const r = dockerRun(['logs', name]);
    return `${r.stdout}${r.stderr}`;
  }

  /** `docker logs -t` of a container (stdout and stderr, each line led by its RFC 3339 time). */
  logsTimestamped(name: string): string {
    const r = dockerRun(['logs', '-t', name]);
    return `${r.stdout}\n${r.stderr}`;
  }

  down(): void {
    for (const name of [...this.containers, `${PREFIX}-client`]) removeContainer(name);
    this.containers.length = 0;
    removeNetwork(NET);
    removeVolume(VOLUME);
  }

  dispose(): void {
    this.down();
    rmSync(this.work, { recursive: true, force: true });
  }
}
