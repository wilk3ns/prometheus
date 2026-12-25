import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { servedHosts } from '@prometheus/edge-render/matrix.mjs';
import { DEFAULT_TRUSTED_PROXIES } from '@prometheus/edge-render/trust.mjs';
import { describeBootFailure, EdgeRefusal } from '../src/errors.js';
import type { FileProbe } from '../src/files.js';
import { DEFAULTS, readEdgePlan } from '../src/plan.js';
import { createPki } from './support/pki.js';

const DOMAIN = 'prometheusedu.localhost';
/** The certificates are issued in beforeAll, to the second: "now" is a minute later, never before their notBefore. */
const now = (): Date => new Date(Date.now() + 60_000);
let dir: string;
let files: Map<string, { text: string; mode: number }>;
let strangerFiles: Map<string, { text: string; mode: number }>;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'edge-plan-'));
  const stack = createPki(dir, 'stack');
  const other = createPki(dir, 'other');
  const good = stack.leaf('edge', servedHosts(DOMAIN));
  const partial = stack.leaf('partial', [DOMAIN, `app.${DOMAIN}`]);
  const stranger = other.leaf('edge', servedHosts(DOMAIN));
  const read = (path: string, mode: number): { text: string; mode: number } => ({
    text: readFileSync(path, 'utf8'),
    mode,
  });
  files = new Map([
    [DEFAULTS.tlsCert, read(good.cert, 0o444)],
    [DEFAULTS.tlsKey, read(good.key, 0o400)],
    [DEFAULTS.upstreamCa, read(stack.caPem, 0o444)],
    ['/partial/cert.pem', read(partial.cert, 0o444)],
    ['/partial/key.pem', read(partial.key, 0o400)],
    ['/other/key.pem', read(stranger.key, 0o400)],
  ]);
  strangerFiles = files;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const probe = (map: Map<string, { text: string; mode: number }>): FileProbe => ({
  inspect: (path) => (map.has(path) ? { isFile: true, mode: map.get(path)?.mode ?? 0 } : undefined),
  read: (path) => map.get(path)?.text,
});

const ENV: Record<string, string> = {
  INFRA_PROFILE: 'self-hosted',
  VENDOR_MODE: 'rehearsal',
  EDGE_MODE: 'localhost',
  PUBLIC_BASE_DOMAIN: DOMAIN,
  EDGE_BIND_ADDRESS: '127.0.0.1',
  EDGE_PUBLIC_HTTPS_PORT: '9443',
  TURNSTILE: 'disabled',
};
const plan = (over: Record<string, string | undefined> = {}, map = files) =>
  readEdgePlan({ ...ENV, ...over }, probe(map), now(), { checkModes: true });
const codes = (over: Record<string, string | undefined>, map = files): string[] => {
  try {
    plan(over, map);
    return [];
  } catch (error) {
    if (error instanceof EdgeRefusal) return [...error.codes];
    throw error;
  }
};

describe('[ADR-S-T8-07] the edge reads its start from the environment of the shared block', () => {
  it('a rehearsal on a localhost edge starts: origins carry the public port, every capability is off, the marker is carried in the public config', () => {
    const { plan: p } = plan();
    expect(p.runtime.origins).toEqual({
      site: `https://${DOMAIN}:9443`,
      app: `https://app.${DOMAIN}:9443`,
      pay: `https://pay.${DOMAIN}:9443`,
      ops: `https://ops.${DOMAIN}:9443`,
      blob: `https://blob.${DOMAIN}:9443`,
    });
    expect(p.runtime).toMatchObject({
      vendorMode: 'rehearsal',
      turnstileSiteKey: null,
      stripePublishableKey: null,
      googleClientId: null,
      appleClientId: null,
      telegramBot: null,
      voice: false,
    });
    expect(p.vendors).toEqual({ stripe: false, turnstile: false, google: false, apple: false, voice: false });
    expect(p.tls).toEqual({ cert: DEFAULTS.tlsCert, key: DEFAULTS.tlsKey });
    expect(p.trustedProxies).toEqual([]);
    expect(p.headers).toEqual({ clientIp: 'x-prom-client-ip', country: 'x-prom-country' });
  });

  it('the P3 mapping: each toggle off is a null public value, each on carries its identifier (shape-checked by the runtime config)', () => {
    const live = {
      VENDOR_MODE: 'live',
      EDGE_MODE: 'cloudflare',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      EDGE_BIND_ADDRESS: undefined,
      IMPRINT_REGISTRY_CODE: '12345678',
      IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
      IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
      TURNSTILE: 'enabled',
      TURNSTILE_SITE_KEY: '0x4AAAAAAAexample',
      PAYMENTS: 'stripe',
      STRIPE_PUBLISHABLE_KEY: 'pk_test_abc123',
      VOICE: 'elevenlabs',
      VOICE_REGION: 'EU',
      TELEGRAM: 'enabled',
      TELEGRAM_BOT_USERNAME: 'PrometheusEduBot',
      GOOGLE_OIDC: 'enabled',
      GOOGLE_OIDC_WEB_CLIENT_ID: 'g.apps.googleusercontent.com',
      APPLE_OIDC: 'enabled',
      APPLE_OIDC_WEB_CLIENT_ID: 'eu.prometheusedu.web',
      EDGE_PUBLIC_HTTPS_PORT: undefined,
    };
    // the certificate of the fixture covers the localhost names: a live public domain needs its own, so the coverage rule is what refuses here
    expect(codes(live)).toEqual(['EDGE_TLS_CERT_INVALID']);
    const issues = (() => {
      try {
        plan(live);
        return [];
      } catch (error) {
        return error instanceof EdgeRefusal ? error.issues : [];
      }
    })();
    expect(issues.join('\n')).toContain('does not cover');
    // everything else in that environment is accepted: with the certificate rule out of the way the plan is complete
    const acme = { ...live, EDGE_MODE: 'acme', ACME_EMAIL: 'ops@prometheusedu.eu' };
    const { plan: p } = plan(acme);
    expect(p.runtime).toMatchObject({
      vendorMode: 'live',
      turnstileSiteKey: '0x4AAAAAAAexample',
      stripePublishableKey: 'pk_test_abc123',
      voice: true,
      telegramBot: 'PrometheusEduBot',
      googleClientId: 'g.apps.googleusercontent.com',
      appleClientId: 'eu.prometheusedu.web',
    });
    expect(p.voiceRegion).toBe('EU');
    expect(p.runtime.origins.site).toBe('https://prometheusedu.eu');
    expect(p.tls).toBeUndefined();
  });

  it('refuses, with its code, an unset or invalid profile, mode and domain; every rule at once', () => {
    expect(codes({ INFRA_PROFILE: 'dev-test' })).toContain('EDGE_CONFIG_INVALID');
    expect(codes({ INFRA_PROFILE: undefined })).toContain('EDGE_CONFIG_INVALID');
    expect(() => plan({ EDGE_MODE: undefined })).toThrow();
    expect(() => plan({ PUBLIC_BASE_DOMAIN: undefined })).toThrow();
    expect(codes({ EDGE_PUBLIC_HTTPS_PORT: '0' })).toEqual(['EDGE_PORT_INVALID']);
    expect(codes({ EDGE_PUBLIC_HTTPS_PORT: '99999' })).toEqual(['EDGE_PORT_INVALID']);
    expect(codes({ EDGE_PUBLIC_HTTPS_PORT: '443; x' })).toEqual(['EDGE_PORT_INVALID']);
  });

  it("the rehearsal locks are the core's: not on a public edge, not on a public name, not on a public bind", () => {
    expect(codes({ EDGE_MODE: 'acme', ACME_EMAIL: 'ops@example.org' })).toContain(
      'REHEARSAL_REQUIRES_LOCALHOST_EDGE',
    );
    expect(codes({ PUBLIC_BASE_DOMAIN: 'prometheusedu.eu' })).toContain(
      'REHEARSAL_REQUIRES_LOCALHOST_DOMAIN',
    );
    expect(codes({ EDGE_BIND_ADDRESS: '0.0.0.0' })).toContain('REHEARSAL_PUBLIC_BIND_FORBIDDEN');
    expect(codes({ EDGE_BIND_ADDRESS: '::' })).toContain('REHEARSAL_PUBLIC_BIND_FORBIDDEN');
    expect(codes({ INFRA_PROFILE: 'azure' })).toContain('REHEARSAL_FORBIDDEN_ON_AZURE');
  });

  it('[A1 H-9] the IMPRINT gate: a public domain or a non-localhost edge needs all three values; a half-typed value is never accepted on localhost', () => {
    const publicLive = {
      VENDOR_MODE: 'live',
      EDGE_MODE: 'cloudflare',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      EDGE_BIND_ADDRESS: undefined,
      TURNSTILE: 'enabled',
      TURNSTILE_SITE_KEY: 'key1',
    };
    expect(codes(publicLive)).toContain('IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN');
    const imprint = {
      IMPRINT_REGISTRY_CODE: '12345678',
      IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
      IMPRINT_VAT_NUMBER: 'EE123456789',
    };
    expect(codes({ ...publicLive, ...imprint })).not.toContain('IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN');
    for (const bad of [
      { IMPRINT_REGISTRY_CODE: '1234' },
      { IMPRINT_REGISTERED_ADDRESS: '[address pending]' },
      { IMPRINT_REGISTERED_ADDRESS: 'TODO fill in later' },
      { IMPRINT_VAT_NUMBER: 'EE12' },
    ])
      expect(codes({ ...publicLive, ...imprint, ...bad }), JSON.stringify(bad)).toContain(
        'IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN',
      );
    // localhost with nothing set is fine (the pages say "registration pending"); a half-typed value is not
    expect(codes({})).toEqual([]);
    expect(codes({ IMPRINT_REGISTRY_CODE: '12' })).not.toEqual([]);
  });

  it('a half-configured capability is refused as the core refuses it: on without its value, off with it', () => {
    expect(codes({ TURNSTILE: 'enabled' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ PAYMENTS: 'stripe' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ TELEGRAM: 'enabled' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ GOOGLE_OIDC: 'enabled' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ VOICE: 'elevenlabs' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ TURNSTILE_SITE_KEY: 'key1' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ STRIPE_PUBLISHABLE_KEY: 'pk_test_x' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ VOICE_REGION: 'EU' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codes({ VOICE: 'maybe' })).toEqual(['EDGE_CONFIG_INVALID']);
  });

  it('[A1 H-1] Turnstile off is a rehearsal-only state: live with it is an invalid public config', () => {
    const live = {
      VENDOR_MODE: 'live',
      EDGE_MODE: 'cloudflare',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      EDGE_BIND_ADDRESS: undefined,
      IMPRINT_REGISTRY_CODE: '12345678',
      IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
      IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
    };
    expect(codes({ ...live, TURNSTILE: 'disabled' })).toContain('EDGE_RUNTIME_CONFIG_INVALID');
  });

  it('a hostile public value is refused by its shape, never rendered', () => {
    for (const hostile of [
      '</script><script>alert(1)</script>',
      "x';alert(1);//",
      'a b',
      '"'.repeat(3),
      'k'.repeat(300),
    ])
      expect(codes({ TURNSTILE: 'enabled', TURNSTILE_SITE_KEY: hostile }), hostile).toEqual([
        'EDGE_RUNTIME_CONFIG_INVALID',
      ]);
    expect(codes({ PAYMENTS: 'stripe', STRIPE_PUBLISHABLE_KEY: 'sk_live_secret' })).toEqual([
      'EDGE_RUNTIME_CONFIG_INVALID',
    ]);
    expect(codes({ PUBLIC_BASE_DOMAIN: 'evil.localhost"><script>' })).not.toEqual([]);
    expect(codes({ TELEGRAM: 'enabled', TELEGRAM_BOT_USERNAME: '<img src=x>' })).toEqual([
      'EDGE_RUNTIME_CONFIG_INVALID',
    ]);
  });

  it('[ADR-S-T8-09] azure needs the blob account as its blob upstream; self-hosted keeps MinIO', () => {
    const azure = {
      INFRA_PROFILE: 'azure',
      VENDOR_MODE: 'live',
      EDGE_MODE: 'acme',
      ACME_EMAIL: 'o@example.org',
    };
    const upstream = (value: string | undefined): string[] =>
      codes({ ...azure, EDGE_UPSTREAM_BLOB: value }).filter((c) => c === 'EDGE_UPSTREAM_INVALID');
    expect(upstream(undefined)).toEqual(['EDGE_UPSTREAM_INVALID']);
    expect(upstream('https://promvault.blob.core.windows.net.evil.example:443')).toHaveLength(1);
    expect(upstream('https://promvault.blob.core.windows.net:443'), 'CONTROL').toEqual([]);
    expect(plan().plan.blobStore).toBe('s3');
  });

  it('the trusted proxies follow the ruling: a list in a non-cloudflare mode, 0.0.0.0/0, and a non-default list off azure are all refused', () => {
    expect(codes({ EDGE_TRUSTED_PROXY_CIDRS: '10.0.0.0/8' })).toEqual(['EDGE_TRUSTED_PROXY_MODE']);
    const cf = {
      VENDOR_MODE: 'live',
      EDGE_MODE: 'cloudflare',
      PUBLIC_BASE_DOMAIN: DOMAIN,
      EDGE_BIND_ADDRESS: undefined,
      TURNSTILE: 'disabled',
    };
    // `live` + Turnstile off is its own refusal; the trusted-proxy codes are the ones asserted here
    const only = (value: string): string[] =>
      codes({ ...cf, EDGE_TRUSTED_PROXY_CIDRS: value }).filter((c) => c.startsWith('EDGE_TRUSTED'));
    expect(only('0.0.0.0/0')).toEqual(['EDGE_TRUSTED_PROXY_ALL']);
    expect(only('::/0')).toEqual(['EDGE_TRUSTED_PROXY_ALL']);
    expect(only('10.0.0.0/8')).toEqual(['EDGE_TRUSTED_PROXY_NON_DEFAULT']);
    expect(only(DEFAULT_TRUSTED_PROXIES.join(','))).toEqual([]);
    expect(only('')).toEqual([]);
  });
});

describe('[ADR-S-T8-05, A1 M-8] the TLS inputs', () => {
  it('a missing certificate, key or stack CA is a refusal naming the variable', () => {
    const none = new Map<string, { text: string; mode: number }>();
    expect(codes({}, none)).toEqual(['EDGE_TLS_FILE_MISSING']);
    const noCa = new Map(files);
    noCa.delete(DEFAULTS.upstreamCa);
    expect(codes({}, noCa)).toEqual(['EDGE_TLS_FILE_MISSING']);
  });

  it('the certificate must cover all seven names, match the key and be valid now; the key must be 0400 or 0440', () => {
    expect(codes({ EDGE_TLS_CERT_FILE: '/partial/cert.pem', EDGE_TLS_KEY_FILE: '/partial/key.pem' })).toEqual(
      ['EDGE_TLS_CERT_INVALID'],
    );
    // a key of another certificate
    expect(codes({ EDGE_TLS_KEY_FILE: '/other/key.pem' })).toEqual(['EDGE_TLS_CERT_INVALID']);
    // not a certificate at all
    const garbage = new Map(files);
    garbage.set(DEFAULTS.tlsCert, { text: 'not a pem', mode: 0o444 });
    expect(codes({}, garbage)).toEqual(['EDGE_TLS_CERT_INVALID']);
    for (const mode of [0o644, 0o640, 0o444, 0o600]) {
      const loose = new Map(files);
      loose.set(DEFAULTS.tlsKey, { text: files.get(DEFAULTS.tlsKey)?.text ?? '', mode });
      expect(codes({}, loose), mode.toString(8)).toEqual(['EDGE_TLS_KEY_MODE']);
    }
    // controls: 0400 and 0440 are accepted, and the days left are reported
    for (const mode of [0o400, 0o440]) {
      const ok = new Map(files);
      ok.set(DEFAULTS.tlsKey, { text: files.get(DEFAULTS.tlsKey)?.text ?? '', mode });
      expect(plan({}, ok).certDaysLeft).toBeGreaterThanOrEqual(1);
    }
    expect(strangerFiles.size).toBeGreaterThan(0);
  });

  it('acme takes an account e-mail and no static certificate', () => {
    const base = {
      VENDOR_MODE: 'live',
      EDGE_MODE: 'acme',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      EDGE_BIND_ADDRESS: undefined,
      TURNSTILE: 'enabled',
      TURNSTILE_SITE_KEY: 'k1',
      IMPRINT_REGISTRY_CODE: '12345678',
      IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
      IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
    };
    expect(codes({ ...base })).toEqual(['EDGE_TLS_INPUT_INVALID']);
    expect(codes({ ...base, ACME_EMAIL: 'ops@prometheusedu.eu', EDGE_TLS_CERT_FILE: '/x/c.pem' })).toEqual([
      'EDGE_TLS_INPUT_INVALID',
    ]);
    expect(codes({ ...base, ACME_EMAIL: 'ops@prometheusedu.eu' })).toEqual([]);
  });
});

describe('the boot line', () => {
  it('a refusal is one JSON line with every code and exit 2; a crash is BOOT_FAILED, exit 1', () => {
    try {
      plan({ EDGE_PUBLIC_HTTPS_PORT: '0', TURNSTILE: 'enabled' });
      expect.unreachable();
    } catch (error) {
      const { line, code } = describeBootFailure(error);
      expect(code).toBe(2);
      expect(line).toMatchObject({ service: 'edge', event: 'BOOT_REFUSED' });
      expect(line['codes']).toEqual(['EDGE_PORT_INVALID', 'VENDOR_HALF_CONFIGURED']);
    }
    expect(describeBootFailure(new Error('disk'))).toEqual({
      line: { service: 'edge', event: 'BOOT_FAILED', error: 'Error: disk' },
      code: 1,
    });
  });
});
