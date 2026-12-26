// T8 P5b-4b: the RENDERED self-hosted Compose configuration (`docker compose config`, every file merged, every variable resolved) against the rules of compose-rules.mjs. Each rule has a failing control: a
// small overlay that breaks exactly that rule must be reported under exactly that code, while the real files (base alone, base plus the rehearsal overlay) report nothing. Needs the `docker` CLI (no daemon).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { checkRenderedCompose, seconds } from '../compose-rules.mjs';

const DIR = fileURLToPath(new URL('..', import.meta.url));
const BASE = join(DIR, 'compose.yaml');
const REHEARSAL = join(DIR, 'compose.rehearsal.yaml');
const work = mkdtempSync(join(tmpdir(), 'selfhost-rules-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const digest = (name: string): string => `registry.example/prometheus/${name}@sha256:${'a'.repeat(64)}`;
const SAMPLE_ENV: Record<string, string> = {
  PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
  PUBLIC_PORT_SUFFIX: ':9443',
  EDGE_MODE: 'localhost',
  EDGE_HTTPS_PORT: '9443',
  EDGE_HTTP_PORT: '9080',
  BREAKER_UAH_PER_EUR: '45',
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  DOCUMENT_CHECKING: 'disabled',
  PROMETHEUS_CORE_IMAGE: digest('core'),
  PROMETHEUS_OPS_API_IMAGE: digest('ops-api'),
  PROMETHEUS_MIGRATE_IMAGE: digest('migrate'),
  PROMETHEUS_EDGE_IMAGE: digest('edge'),
  PROMETHEUS_WEB_SSR_IMAGE: digest('web-ssr'),
  PROMETHEUS_DOC_SANDBOX_IMAGE: digest('doc-sandbox'),
  PROMETHEUS_WIKI_CURATOR_IMAGE: digest('wiki-curator'),
  PROMETHEUS_CURATOR_NET_IMAGE: digest('curator-net'),
};

/** The environment of one render: the process environment minus every variable the compose files read (so the developer's shell cannot change the result), plus the sample values. */
function renderEnv(): NodeJS.ProcessEnv {
  const names = new Set<string>();
  for (const file of [BASE, REHEARSAL])
    for (const m of readFileSync(file, 'utf8').matchAll(/\$\{([A-Z0-9_]+)/g)) names.add(m[1] ?? '');
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!names.has(key)) env[key] = value;
  return { ...env, ...SAMPLE_ENV };
}

type Rendered = Record<string, unknown>;

function render(files: readonly string[], env: NodeJS.ProcessEnv = renderEnv()): Rendered {
  const args = [
    'compose',
    '-p',
    'prometheus-selfhost-rules',
    ...files.flatMap((f) => ['-f', f]),
    'config',
    '--format',
    'json',
  ];
  const result = spawnSync('docker', args, { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`docker compose config failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as Rendered;
}

let counter = 0;
function overlay(yaml: string): string {
  counter += 1;
  const file = join(work, `overlay-${String(counter)}.yaml`);
  writeFileSync(file, yaml);
  return file;
}

const codes = (config: Rendered): string[] =>
  [...new Set(checkRenderedCompose(config).map((v) => v.code))].sort();

describe('the real files satisfy every rule (RT-02 network, RT-05 secrets, ADR-S-T8-05/06/07)', () => {
  it('T8 P6-4: the signature updater has the memory freshclam needs to test a new database (about 820 MiB measured; 512 MiB is killed and nothing ever updates)', () => {
    const services = render([BASE])['services'] as Record<string, { mem_limit?: string }>;
    expect(Number(services['clamav-updater']?.mem_limit)).toBeGreaterThanOrEqual(1536 * 1024 * 1024);
  });

  it('base alone: no violation, and only the edge publishes, on loopback', () => {
    const config = render([BASE]);
    expect(checkRenderedCompose(config)).toEqual([]);
    const services = config['services'] as Record<string, { ports?: { host_ip: string; target: number }[] }>;
    const published = Object.entries(services).flatMap(([name, s]) =>
      (s.ports ?? []).map((p) => `${name}:${String(p.target)}@${p.host_ip}`),
    );
    expect(published.sort()).toEqual(['edge:8080@127.0.0.1', 'edge:8443@127.0.0.1']);
  });

  it('base plus the rehearsal overlay: no violation; Mailpit is the one added service and publishes on loopback only', () => {
    const base = render([BASE]);
    const rehearsal = render([BASE, REHEARSAL]);
    expect(checkRenderedCompose(rehearsal)).toEqual([]);
    const names = (c: Rendered): string[] => Object.keys(c['services'] as object).sort();
    expect(names(rehearsal).filter((n) => !names(base).includes(n))).toEqual(['mailpit']);
    // A1 H-1: the same images, byte for byte, in live and in rehearsal
    const image = (c: Rendered, n: string): unknown =>
      (c['services'] as Record<string, { image: unknown }>)[n]?.image;
    for (const name of names(base)) expect(image(rehearsal, name)).toBe(image(base, name));
  });

  it('the rehearsal turns every vendor off in core AND edge, and replays recorded answers from a read-only mount', () => {
    const services = render([BASE, REHEARSAL])['services'] as Record<
      string,
      { environment: Record<string, string>; volumes?: { target: string; read_only?: boolean }[] }
    >;
    for (const name of ['core', 'edge'])
      expect(services[name]?.environment).toMatchObject({
        VENDOR_MODE: 'rehearsal',
        PAYMENTS: 'disabled',
        TURNSTILE: 'disabled',
        VOICE: 'disabled',
        TELEGRAM: 'disabled',
        GOOGLE_OIDC: 'disabled',
        APPLE_OIDC: 'disabled',
      });
    expect(services['core']?.environment).toMatchObject({
      AI_MODE: 'replay',
      AI_CASSETTE_DIR: '/run/prometheus/cassettes',
      MAIL_PROVIDER: 'smtp',
      SMTP_HOST: 'mailpit',
      OPS_ALERTS: 'disabled',
    });
    const cassettes = services['core']?.volumes?.find((v) => v.target === '/run/prometheus/cassettes');
    expect(cassettes?.read_only).toBe(true);
    expect(services['mailpit']?.environment).toMatchObject({ MP_SMTP_REQUIRE_STARTTLS: 'true' });
    expect(services['mailpit']?.environment['MP_UI_TLS_CERT']).toBeTruthy();
  });

  it('a first-party image has no default: the render fails without it (no tag can slip in)', () => {
    const env = renderEnv();
    delete env['PROMETHEUS_CORE_IMAGE'];
    expect(() => render([BASE], env)).toThrow(/PROMETHEUS_CORE_IMAGE is required/);
  });

  it('the stop grace period parser reads what Compose prints', () => {
    expect([seconds('30s'), seconds('1m0s'), seconds('1m'), seconds('10s'), seconds('')]).toEqual([
      30,
      60,
      60,
      10,
      Number.NaN,
    ]);
  });
});

interface Control {
  readonly rule: string;
  readonly code: string;
  readonly files: 'base' | 'rehearsal';
  readonly yaml: string;
}

const CONTROLS: readonly Control[] = [
  {
    rule: 'a second published port',
    code: 'PUBLISHED_PORT_FORBIDDEN',
    files: 'base',
    yaml: `services:\n  core:\n    ports: ['127.0.0.1:18787:8787']\n`,
  },
  {
    rule: 'a published port on every address (the edge)',
    code: 'PUBLISHED_BIND_FORBIDDEN',
    files: 'base',
    yaml: `services:\n  edge:\n    ports: !override ['9443:8443']\n`,
  },
  {
    rule: 'a LAN bind in the rehearsal (the edge)',
    code: 'PUBLISHED_BIND_FORBIDDEN',
    files: 'rehearsal',
    yaml: `services:\n  edge:\n    ports: !override ['192.168.1.20:9443:8443', '127.0.0.1:9080:8080']\n`,
  },
  {
    rule: 'a LAN bind in the rehearsal (Mailpit)',
    code: 'PUBLISHED_BIND_FORBIDDEN',
    files: 'rehearsal',
    yaml: `services:\n  mailpit:\n    ports: !override ['0.0.0.0:8826:8025']\n`,
  },
  {
    rule: 'a service with a secret it does not need',
    code: 'SECRET_NOT_NEEDED',
    files: 'base',
    yaml: `services:\n  core:\n    volumes:\n      - secrets_migrate:/run/prometheus/migrate:ro\n`,
  },
  {
    rule: 'the sandbox reading the key the core signs with',
    code: 'SECRET_NOT_NEEDED',
    files: 'base',
    yaml: `services:\n  doc-sandbox:\n    volumes:\n      - secrets_core:/run/prometheus/core:ro\n`,
  },
  {
    rule: 'the core reading the sandbox volume',
    code: 'SECRET_NOT_NEEDED',
    files: 'base',
    yaml: `services:\n  core:\n    volumes:\n      - secrets_sandbox:/run/prometheus/sandbox:ro\n`,
  },
  {
    rule: 'clamd with a route out',
    code: 'NETWORK_NOT_INTERNAL',
    files: 'base',
    yaml: `networks:\n  clamd_internal:\n    internal: false\n`,
  },
  {
    rule: 'the signature updater on a network of the stack',
    code: 'NETWORK_NOT_ALLOWED',
    files: 'base',
    yaml: `services:\n  clamav-updater:\n    networks:\n      - clamd_internal\n`,
  },
  {
    rule: 'a writable secret mount',
    code: 'SECRET_MOUNT_WRITABLE',
    files: 'base',
    yaml: `services:\n  core:\n    volumes: !override\n      - secrets_core:/run/prometheus/secrets\n      - pki_public:/run/prometheus/pki:ro\n`,
  },
  {
    rule: 'a folder of the host another service may write (T8 P17.3)',
    code: 'HOST_FOLDER_WRITABLE',
    files: 'base',
    yaml: `services:\n  edge:\n    volumes:\n      - type: bind\n        source: ./exports\n        target: /run/prometheus/erasures\n        bind:\n          create_host_path: false\n`,
  },
  {
    rule: 'a second folder of the host the core may write (T8 P17.3)',
    code: 'HOST_FOLDER_WRITABLE',
    files: 'base',
    yaml: `services:\n  core:\n    volumes:\n      - ./somewhere:/data\n`,
  },
  {
    rule: 'an export folder the engine would make itself when its disk is missing (T8 P17.3)',
    code: 'HOST_FOLDER_CREATED',
    files: 'base',
    yaml: `services:\n  core:\n    volumes: !override\n      - secrets_core:/run/prometheus/secrets:ro\n      - pki_public:/run/prometheus/pki:ro\n      - ./exports:/run/prometheus/erasures\n`,
  },
  {
    rule: 'a secret in an environment value (by name)',
    code: 'SECRET_IN_ENVIRONMENT',
    files: 'base',
    yaml: `services:\n  core:\n    environment:\n      S3_SECRET_ACCESS_KEY: hunter2\n`,
  },
  {
    rule: 'a secret in an environment value (a password in a URL)',
    code: 'SECRET_IN_ENVIRONMENT',
    files: 'base',
    yaml: `services:\n  core:\n    environment:\n      VALKEY_URL: rediss://:aPassword1@valkey:6379\n`,
  },
  {
    rule: 'a secret in an environment value (a long token under an innocent name)',
    code: 'SECRET_IN_ENVIRONMENT',
    files: 'base',
    yaml: `services:\n  core:\n    environment:\n      SOMETHING: ${'Zq3'.repeat(15)}\n`,
  },
  {
    rule: 'a credential in a command',
    code: 'SECRET_IN_COMMAND',
    files: 'base',
    yaml: `services:\n  valkey:\n    command: !override [valkey-server, --requirepass, hunter2]\n`,
  },
  {
    rule: 'an overlay that changes a mode fact for one service',
    code: 'MODE_FACT_DIVERGES',
    files: 'rehearsal',
    yaml: `services:\n  ops-api:\n    environment:\n      VENDOR_MODE: live\n`,
  },
  {
    rule: 'an overlay that changes a vendor toggle for the edge alone',
    code: 'MODE_FACT_DIVERGES',
    files: 'rehearsal',
    yaml: `services:\n  edge:\n    environment:\n      PAYMENTS: stripe\n`,
  },
  {
    rule: 'a third-party image without a digest',
    code: 'IMAGE_NOT_PINNED',
    files: 'base',
    yaml: `services:\n  postgres:\n    image: pgvector/pgvector:pg17\n`,
  },
  {
    rule: 'a first-party image without a digest',
    code: 'IMAGE_NOT_PINNED',
    files: 'base',
    yaml: `services:\n  core:\n    image: prometheus/core:latest\n`,
  },
  {
    rule: 'a service on a network it may not join (the edge on data)',
    code: 'NETWORK_NOT_ALLOWED',
    files: 'base',
    yaml: `services:\n  edge:\n    networks: [data]\n`,
  },
  {
    rule: 'a service on a network it may not join (web-ssr with a route out)',
    code: 'NETWORK_NOT_ALLOWED',
    files: 'base',
    yaml: `services:\n  web-ssr:\n    networks: [core_out]\n`,
  },
  {
    rule: 'R1: the ops-api back on mail_net (it has no SMTP configuration, and Mailpit shows every sign-in code)',
    code: 'NETWORK_NOT_ALLOWED',
    files: 'rehearsal',
    yaml: `services:\n  ops-api:\n    networks: [mail_net]\n`,
  },
  {
    rule: 'a network that is no longer internal',
    code: 'NETWORK_NOT_INTERNAL',
    files: 'base',
    yaml: `networks:\n  front:\n    internal: !override false\n`,
  },
  {
    rule: 'T8 P6-2: mail_net with a route out again (it was the one non-internal network of the rehearsal)',
    code: 'NETWORK_NOT_INTERNAL',
    files: 'rehearsal',
    yaml: `networks:\n  mail_net:\n    internal: !override false\n`,
  },
  {
    rule: 'T8 P6-2: the publishing mail network masquerades again (the option is gone)',
    code: 'NETWORK_MASQUERADES',
    files: 'rehearsal',
    yaml: `networks:\n  mail_pub:\n    driver_opts: !reset {}\n`,
  },
  {
    rule: 'T8 P6-2: the publishing mail network masquerades (the option is true)',
    code: 'NETWORK_MASQUERADES',
    files: 'rehearsal',
    yaml: `networks:\n  mail_pub:\n    driver_opts:\n      com.docker.network.bridge.enable_ip_masquerade: 'true'\n`,
  },
  {
    rule: 'T8 P6-2: core on the publishing mail network (only Mailpit may be on it)',
    code: 'NETWORK_NOT_ALLOWED',
    files: 'rehearsal',
    yaml: `services:\n  core:\n    networks: [mail_pub]\n`,
  },
  {
    rule: 'a missing hardening flag: writable root',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  valkey:\n    read_only: false\n`,
  },
  {
    rule: 'a missing hardening flag: capabilities kept',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  core:\n    cap_drop: !reset []\n`,
  },
  {
    rule: 'a missing hardening flag: an added capability',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  core:\n    cap_add: [NET_ADMIN]\n`,
  },
  {
    rule: 'the curator given the capability its sidecar holds (the exception is by name)',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  curator:\n    cap_add: [NET_ADMIN]\n`,
  },
  {
    rule: 'the egress sidecar given a second capability',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  curator-net:\n    cap_add: [NET_RAW]\n`,
  },
  {
    rule: 'a privileged egress sidecar',
    code: 'SERVICE_ESCAPES_ISOLATION',
    files: 'base',
    yaml: `services:\n  curator-net:\n    privileged: true\n`,
  },
  {
    rule: 'the curator in another namespace than its sidecar',
    code: 'SERVICE_ESCAPES_ISOLATION',
    files: 'base',
    yaml: `services:\n  curator:\n    network_mode: service:minio\n`,
  },
  {
    rule: 'the curator on the host network',
    code: 'SERVICE_ESCAPES_ISOLATION',
    files: 'base',
    yaml: `services:\n  curator:\n    network_mode: host\n`,
  },
  {
    rule: 'the curator with networks of its own instead of the namespace',
    code: 'SERVICE_ESCAPES_ISOLATION',
    files: 'base',
    yaml: `services:\n  curator:\n    network_mode: !reset null\n    networks: [data]\n`,
  },
  {
    rule: "another service joining the sidecar's namespace",
    code: 'SERVICE_ESCAPES_ISOLATION',
    files: 'base',
    yaml: `services:\n  web-ssr:\n    networks: !reset []\n    network_mode: service:curator-net\n`,
  },
  {
    rule: 'the sidecar on a network that leads to the core',
    code: 'NETWORK_NOT_ALLOWED',
    files: 'base',
    yaml: `services:\n  curator-net:\n    networks: [front]\n`,
  },
  {
    rule: 'the sidecar allowing an address that is not the store (the core)',
    code: 'EGRESS_ADDRESS_MISMATCH',
    files: 'base',
    yaml: `services:\n  curator-net:\n    environment:\n      EGRESS_MINIO_ADDRESS: 172.29.42.10\n`,
  },
  {
    rule: 'the curator reading the core secrets',
    code: 'SECRET_NOT_NEEDED',
    files: 'base',
    yaml: `services:\n  curator:\n    volumes:\n      - secrets_core:/run/prometheus/core:ro\n`,
  },
  {
    rule: 'a missing hardening flag: privileges may grow',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  ops-api:\n    security_opt: !reset []\n`,
  },
  {
    rule: 'a missing hardening flag: no init',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  web-ssr:\n    init: false\n`,
  },
  {
    rule: 'a missing hardening flag: no memory limit',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  edge:\n    mem_limit: !reset null\n`,
  },
  {
    rule: 'a missing hardening flag: no tmpfs',
    code: 'HARDENING_MISSING',
    files: 'base',
    yaml: `services:\n  migrate:\n    tmpfs: !reset []\n`,
  },
  {
    rule: 'a grace period under 30 s',
    code: 'GRACE_TOO_SHORT',
    files: 'base',
    yaml: `services:\n  core:\n    stop_grace_period: 10s\n`,
  },
  {
    rule: 'a listener that binds another address than its network address',
    code: 'LISTEN_ADDRESS_MISMATCH',
    files: 'base',
    yaml: `services:\n  core:\n    environment:\n      HTTP_BIND_ADDRESS: 0.0.0.0\n`,
  },
  {
    rule: 'a public origin without the published port',
    code: 'ORIGIN_PORT_MISMATCH',
    files: 'base',
    yaml: `services:\n  core:\n    environment:\n      APP_PUBLIC_ORIGIN: https://app.prometheusedu.localhost\n`,
  },
  {
    rule: 'a service that mounts the engine socket',
    code: 'SERVICE_ESCAPES_ISOLATION',
    files: 'base',
    yaml: `services:\n  core:\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n`,
  },
];

describe('every rejection has a failing control (the same files plus one breaking overlay)', () => {
  it.each(CONTROLS)('$rule is reported as $code', ({ code, files, yaml }) => {
    const config = render(files === 'base' ? [BASE, overlay(yaml)] : [BASE, REHEARSAL, overlay(yaml)]);
    const found = codes(config);
    expect(found).toContain(code);
    // the control breaks its own rule and little else: a broader failure would mean the real files are already near a second rule
    expect(found.length).toBeLessThanOrEqual(2);
  });
});
