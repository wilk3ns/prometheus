import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { secretsDirFor, STRONG } from './support/listener-secrets.js';
import { CA, liveSelfHostedEnv, rehearsalSelfHostedEnv } from './support/prod-env.js';

/**
 * [ADR-S-T8-01][ADR-S-T8-03][ENG-T8 1.2] The production ENTRIES, started as real processes: a missing or half-set configuration is REFUSED (one `BOOT_REFUSED` JSON line with the codes, exit 2) and
 * the process never falls back to a default. The IMPRINT gate (A1 H-9) is one of the refusals. Control: a complete configuration passes the configuration stage (the entry then fails LATER, on the
 * missing secrets, with a different event and exit code, proving the refusal above came from the configuration and not from a broken entry).
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const ROOT = join(SRC, '..', '..', '..');

interface Outcome {
  readonly code: number | null;
  readonly line: Record<string, unknown>;
  /** The JSON lines the entry printed on stdout before it ended (boot notices). */
  readonly stdout: readonly Record<string, unknown>[];
}

const run = (entry: string, env: Record<string, string | undefined>): Promise<Outcome> =>
  new Promise((resolve, reject) => {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) clean[k] = v;
    const p = spawn(process.execPath, ['--import', 'tsx', join(SRC, entry)], {
      cwd: ROOT,
      env: { PATH: process.env['PATH'] ?? '', SystemRoot: process.env['SystemRoot'] ?? '', ...clean },
    });
    let stderr = '';
    let stdout = '';
    p.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    p.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      const last = stderr.trim().split('\n').at(-1) ?? '{}';
      try {
        resolve({
          code,
          line: JSON.parse(last) as Record<string, unknown>,
          stdout: stdout
            .split('\n')
            .filter((l) => l.startsWith('{'))
            .map((l) => JSON.parse(l) as Record<string, unknown>),
        });
      } catch {
        reject(
          new Error(`the entry ended with code ${String(code)} and no JSON line: ${stderr.slice(-400)}`),
        );
      }
    });
  });

describe('[ADR-S-T8-03] production entries refuse a missing or half-set configuration (exit 2, never a fallback)', () => {
  it('core: an empty environment is refused with the missing keys named', async () => {
    const r = await run('server-prod.ts', {});
    expect(r.code).toBe(2);
    expect(r.line['event']).toBe('BOOT_REFUSED');
    expect(JSON.stringify(r.line['issues'])).toContain('INFRA_PROFILE');
  }, 60_000);

  it('core: a dev-test profile is refused by the production entry', async () => {
    const r = await run('server-prod.ts', { ...liveSelfHostedEnv(), INFRA_PROFILE: 'dev-test' });
    expect(r.code).toBe(2);
    expect(r.line['event']).toBe('BOOT_REFUSED');
    // refused for the rule it names (the profile), not for something else that is missing
    expect(r.line['issues']).toEqual([expect.stringContaining('INFRA_PROFILE: Invalid option')]);
    expect(r.line['codes']).toEqual([]);
  }, 60_000);

  it('core: a live self-hosted configuration with the IMPRINT keys absent is refused with IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN', async () => {
    const r = await run(
      'server-prod.ts',
      liveSelfHostedEnv({
        IMPRINT_REGISTRY_CODE: undefined,
        IMPRINT_REGISTERED_ADDRESS: undefined,
        IMPRINT_VAT_NUMBER: undefined,
      }),
    );
    expect(r.code).toBe(2);
    expect(r.line['codes']).toContain('IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN');
  }, 60_000);

  it('core: a half-set imprint (the address missing) is refused', async () => {
    const r = await run('server-prod.ts', liveSelfHostedEnv({ IMPRINT_REGISTERED_ADDRESS: undefined }));
    expect(r.code).toBe(2);
    expect(r.line['event']).toBe('BOOT_REFUSED');
    expect(r.line['codes']).toEqual(['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN']);
    expect(JSON.stringify(r.line['issues'])).toContain('IMPRINT_REGISTERED_ADDRESS');
  }, 60_000);

  it('core: live vendors with the rehearsal mail provider (a local fake in a live deployment) are refused', async () => {
    const r = await run('server-prod.ts', liveSelfHostedEnv({ MAILPIT_SMTP_HOST: 'mailpit' }));
    expect(r.code).toBe(2);
    expect(r.line['event']).toBe('BOOT_REFUSED');
    expect(r.line['codes']).toEqual(['LOCAL_FAKE_FORBIDDEN']);
  }, 60_000);

  it('CONTROL: a complete configuration passes the configuration stage and stops later, on the first missing secret (SECRET_MISSING, never a configuration code)', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'prom-no-secrets-'));
    const r = await run('server-prod.ts', liveSelfHostedEnv({ SECRETS_DIR: empty }));
    const codes = (r.line['codes'] ?? []) as string[];
    expect(codes).not.toContain('IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN');
    expect(JSON.stringify(r.line['issues'] ?? [])).not.toContain('INFRA_PROFILE');
    expect(r.code).toBe(2);
    expect(r.line['codes']).toEqual(['SECRET_MISSING']);
  }, 60_000);

  it('ops-api: an empty environment, and a dev-test profile, are refused', async () => {
    const empty = await run('ops-server-prod.ts', {});
    expect(empty.code).toBe(2);
    expect(empty.line['event']).toBe('BOOT_REFUSED');
    // a COMPLETE ops-api environment, so the profile is the only thing wrong (a core environment lacks OPS_API_SERVER_DATABASE_URL and would be refused for that)
    const dev = await run(
      'ops-server-prod.ts',
      opsApiEnv({
        INFRA_PROFILE: 'dev-test',
        PG_SSLROOTCERT: undefined,
        VALKEY_URL: 'redis://valkey:6379',
        VALKEY_CA_PATH: undefined,
      }),
    );
    expect(dev.code).toBe(2);
    expect(dev.line['event']).toBe('BOOT_REFUSED');
    expect(dev.line['issues']).toEqual([
      expect.stringContaining('this entry runs the production profiles only'),
    ]);
    // control: the same environment with the production profile passes the profile stage
    const ok = await run('ops-server-prod.ts', opsApiEnv());
    expect(JSON.stringify(ok.line['issues'] ?? [])).not.toContain('INFRA_PROFILE');
  }, 60_000);

  it('core: [P4/P5 s1] a live configuration with OPS_ALERTS disabled (or unset) is refused with OPS_ALERTS_DISABLED_FORBIDDEN', async () => {
    for (const over of [{ OPS_ALERTS: 'disabled' }, { OPS_ALERTS: undefined }]) {
      const r = await run('server-prod.ts', liveSelfHostedEnv(over));
      expect(r.code).toBe(2);
      expect(r.line['codes']).toContain('OPS_ALERTS_DISABLED_FORBIDDEN');
    }
  }, 60_000);

  it('core: [P5b-2 H-2][P5b-2 H-3] no client-IP header, a wrong one, payments without mail and a live stack with no sign-in route are each refused with their own code', async () => {
    const noMail = { MAIL_PROVIDER: undefined, MAIL_FROM: undefined };
    const noOidc = {
      GOOGLE_OIDC: 'disabled',
      GOOGLE_OIDC_CLIENT_IDS: undefined,
      APPLE_OIDC: 'disabled',
      APPLE_OIDC_CLIENT_IDS: undefined,
    };
    const rows: readonly [string, Record<string, string | undefined>, string][] = [
      ['unset header', { CLIENT_IP_HEADER: undefined }, 'CLIENT_IP_HEADER_REQUIRED'],
      ['other header', { CLIENT_IP_HEADER: 'cf-connecting-ip' }, 'CLIENT_IP_HEADER_INVALID'],
      ['payments, no mail', { ...noMail }, 'MAIL_REQUIRED_FOR_PAYMENTS'],
      ['no sign-in route', { ...noMail, ...noOidc, PAYMENTS: 'disabled' }, 'SIGN_IN_UNAVAILABLE'],
    ];
    for (const [label, over, code] of rows) {
      const r = await run('server-prod.ts', liveSelfHostedEnv(over));
      expect(r.code, label).toBe(2);
      expect(r.line['codes'], label).toContain(code);
    }
  }, 120_000);

  it('core: [P4/P5 s1] a rehearsal with OPS_ALERTS off logs OPS_ALERTS_DISABLED at boot; a live stack with alerts on does not (control)', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'prom-no-secrets-'));
    const rehearsal = await run('server-prod.ts', rehearsalSelfHostedEnv({ SECRETS_DIR: empty }));
    // the two named rehearsal states, in this order (M-13: a rehearsal checks no documents until P6)
    expect(rehearsal.stdout.map((l) => l['event'])).toEqual([
      'OPS_ALERTS_DISABLED',
      'DOCUMENT_CHECKING_DISABLED',
    ]);
    expect(rehearsal.code).toBe(2);
    expect(rehearsal.line['codes']).toEqual(['SECRET_MISSING']);
    const live = await run('server-prod.ts', liveSelfHostedEnv({ SECRETS_DIR: empty }));
    expect(live.stdout).toEqual([]);
    expect(live.line['codes']).toEqual(['SECRET_MISSING']);
  }, 60_000);

  it('core: [P4/P5 c1] a VALKEY_URL that carries a password is refused with VALKEY_PASSWORD_IN_URL, and the line never prints it', async () => {
    const r = await run(
      'server-prod.ts',
      liveSelfHostedEnv({ VALKEY_URL: 'rediss://:PW-LEAK-1@valkey:6379' }),
    );
    expect(r.code).toBe(2);
    expect(r.line['codes']).toContain('VALKEY_PASSWORD_IN_URL');
    expect(JSON.stringify(r.line)).not.toContain('LEAK');
  }, 60_000);

  it('core: [P4/P5 c1] the credential-free configuration reaches the secrets and asks for valkey_password FIRST (the entry joins it in memory)', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'prom-no-secrets-'));
    const r = await run('server-prod.ts', liveSelfHostedEnv({ SECRETS_DIR: empty }));
    expect(JSON.stringify(r.line['issues'])).toContain('valkey_password');
  }, 60_000);
});

/** A complete production ops-api environment (no password anywhere: the database and Valkey passwords are secret files). */
const opsApiEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  INFRA_PROFILE: 'self-hosted',
  OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@postgres:5432/prometheus?sslmode=verify-full',
  S3_OPS_READ_USER: 'prometheus-ops-read',
  S3_ENDPOINT: 'https://blob.prometheusedu.eu',
  PG_SSLROOTCERT: CA,
  VALKEY_URL: 'rediss://valkey:6379',
  VALKEY_CA_PATH: CA,
  SECRETS_DIR: mkdtempSync(join(tmpdir(), 'prom-no-secrets-')),
  PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  EDGE_MODE: 'acme',
  VENDOR_MODE: 'live',
  ...over,
});

describe('[P4/P5 s2][P4/P5 c1] the ops-api entry', () => {
  it('CONTROL: a complete configuration passes the configuration stage and asks for its database password secret', async () => {
    const r = await run('ops-server-prod.ts', opsApiEnv());
    expect(r.code).toBe(2);
    expect(r.line['codes']).toEqual(['SECRET_MISSING']);
    expect(JSON.stringify(r.line['issues'])).toContain('ops_api_server_db_password');
  }, 60_000);

  it('EDGE_MODE is required (it states the facts the marker rule and the facts check compare)', async () => {
    const r = await run('ops-server-prod.ts', opsApiEnv({ EDGE_MODE: undefined }));
    expect(r.code).toBe(2);
    expect(JSON.stringify(r.line['issues'])).toContain('EDGE_MODE: required');
  }, 60_000);

  it('a rehearsal on a public edge is refused with REHEARSAL_REQUIRES_LOCALHOST_EDGE', async () => {
    const r = await run('ops-server-prod.ts', opsApiEnv({ VENDOR_MODE: 'rehearsal' }));
    expect(r.code).toBe(2);
    expect(r.line['codes']).toContain('REHEARSAL_REQUIRES_LOCALHOST_EDGE');
  }, 60_000);

  it('a VALKEY_URL that carries a password is refused with VALKEY_PASSWORD_IN_URL, and the line never prints it', async () => {
    const r = await run('ops-server-prod.ts', opsApiEnv({ VALKEY_URL: 'rediss://:PW-LEAK-2@valkey:6379' }));
    expect(r.code).toBe(2);
    expect(r.line['codes']).toContain('VALKEY_PASSWORD_IN_URL');
    expect(JSON.stringify(r.line)).not.toContain('LEAK');
  }, 60_000);
});

/**
 * [P5b-4a] the LISTENER rules of the production entries, on Linux only (the secrets adapter needs POSIX modes 0400, which Windows cannot give): after the configuration and the first secrets, and
 * before anything is opened, the entry refuses with `HTTP_BIND_WILDCARD` / `HTTP_TLS_INVALID` and never falls back to a wildcard or plain HTTP. CONTROL: a specific address and a valid leaf pass the stage and
 * the entry stops LATER, on the next missing secret, with a different code.
 */
describe.skipIf(process.platform === 'win32')(
  '[P5b-4a] production entries: the listener is one address and TLS only',
  () => {
    const coreEnv = (
      dir: string,
      over: Record<string, string | undefined> = {},
    ): Record<string, string | undefined> =>
      liveSelfHostedEnv({ SECRETS_DIR: dir, HTTP_BIND_ADDRESS: '127.0.0.1', ...over });
    const opsEnv = (
      dir: string,
      over: Record<string, string | undefined> = {},
    ): Record<string, string | undefined> =>
      opsApiEnv({ SECRETS_DIR: dir, HTTP_BIND_ADDRESS: '127.0.0.1', ...over });
    const coreDir = (tls: Parameters<typeof secretsDirFor>[2] = {}): string =>
      secretsDirFor('core', { valkey_password: STRONG }, tls);
    const opsDir = (tls: Parameters<typeof secretsDirFor>[2] = {}): string =>
      secretsDirFor('ops-api', { valkey_password: STRONG, ops_api_server_db_password: STRONG }, tls);

    it('CONTROL: core with one specific address and a valid leaf passes the listener stage and stops later on the next missing secret', async () => {
      const r = await run('server-prod.ts', coreEnv(coreDir()));
      expect(r.code).toBe(2);
      expect(r.line['codes']).toEqual(['SECRET_MISSING']);
      expect(JSON.stringify(r.line['issues'])).not.toContain('http_tls');
    }, 60_000);

    it('CONTROL: ops-api with one specific address and a valid leaf passes the listener stage and stops later (its database is not reachable)', async () => {
      const r = await run('ops-server-prod.ts', opsEnv(opsDir()));
      expect(r.line['codes'] ?? []).not.toContain('HTTP_TLS_INVALID');
      expect(r.line['codes'] ?? []).not.toContain('HTTP_BIND_WILDCARD');
    }, 60_000);

    it.each([
      ['unset', undefined],
      ['0.0.0.0', '0.0.0.0'],
      ['::', '::'],
      ['empty', ''],
    ])(
      'core and ops-api refuse HTTP_BIND_ADDRESS %s with HTTP_BIND_WILDCARD',
      async (_label, value) => {
        const core = await run('server-prod.ts', coreEnv(coreDir(), { HTTP_BIND_ADDRESS: value }));
        expect(core.code).toBe(2);
        expect(core.line['codes']).toEqual(['HTTP_BIND_WILDCARD']);
        const ops = await run('ops-server-prod.ts', opsEnv(opsDir(), { HTTP_BIND_ADDRESS: value }));
        expect(ops.code).toBe(2);
        expect(ops.line['codes']).toEqual(['HTTP_BIND_WILDCARD']);
      },
      120_000,
    );

    it.each([
      ['no certificate or key', false, ['http_tls_cert_pem: missing', 'http_tls_key_pem: missing']],
      [
        "a key that is not the certificate's",
        { foreignKey: true },
        ['http_tls_key_pem: does not belong to the certificate'],
      ],
      [
        'a leaf for another service',
        { dns: 'web-ssr' },
        ["http_tls_cert_pem: subjectAltName does not name the service '%s'"],
      ],
    ] as const)(
      'core and ops-api refuse %s with HTTP_TLS_INVALID',
      async (_label, tls, reasons) => {
        const core = await run('server-prod.ts', coreEnv(coreDir(tls)));
        expect(core.code).toBe(2);
        expect(core.line['codes']).toEqual(['HTTP_TLS_INVALID']);
        expect(core.line['issues']).toEqual(reasons.map((r) => r.replace('%s', 'core')));
        const ops = await run('ops-server-prod.ts', opsEnv(opsDir(tls)));
        expect(ops.code).toBe(2);
        expect(ops.line['codes']).toEqual(['HTTP_TLS_INVALID']);
        expect(ops.line['issues']).toEqual(reasons.map((r) => r.replace('%s', 'ops-api')));
      },
      120_000,
    );
  },
);
