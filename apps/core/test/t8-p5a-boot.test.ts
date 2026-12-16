import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadOpsApiConfig, loadProdCoreConfig, type VendorMode } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { deploymentMarkerCheck } from '../src/serve/boot-checks.js';
import { capabilityNotices } from '../src/serve/notices.js';
import { withValkeyPassword } from '../src/serve/valkey-credentials.js';
import { CA, liveSelfHostedEnv, rehearsalSelfHostedEnv } from './support/prod-env.js';

/**
 * [P4/P5 ruling s1, s2, c1] the boot-time rules the production entries share: the two-way deployment marker (one check for core and ops-api), the OPS_ALERTS_DISABLED notice, and the Valkey
 * password joined in memory. The entries take `deploymentMarkerCheck(config.deployment.vendorMode)` from the configuration their own loader produced, so the table below runs each PROCESS'S
 * loader and feeds the check a marker: all four vendor-mode x marker states per process.
 */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const NO_DB = {} as unknown as Database;

const opsApiEnv = (over: Record<string, string | undefined>): Record<string, string | undefined> => ({
  INFRA_PROFILE: 'self-hosted',
  OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@postgres:5432/prometheus',
  PG_SSLROOTCERT: CA,
  VALKEY_URL: 'rediss://valkey:6379',
  VALKEY_CA_PATH: CA,
  SECRETS_DIR: '/run/prometheus/secrets',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  EDGE_MODE: 'acme',
  ...over,
});

/** What each process derives its vendor mode from: its own loader over its own environment. */
const processes: readonly { readonly name: string; readonly modeOf: (mode: VendorMode) => VendorMode }[] = [
  {
    name: 'core',
    modeOf: (mode) =>
      loadProdCoreConfig(mode === 'live' ? liveSelfHostedEnv() : rehearsalSelfHostedEnv()).deployment
        .vendorMode,
  },
  {
    name: 'ops-api',
    modeOf: (mode) => {
      const deployment = loadOpsApiConfig(
        mode === 'live'
          ? opsApiEnv({ VENDOR_MODE: 'live' })
          : opsApiEnv({
              VENDOR_MODE: 'rehearsal',
              EDGE_MODE: 'localhost',
              PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
            }),
      ).deployment;
      if (deployment === undefined) throw new Error('a production profile always has facts');
      return deployment.vendorMode;
    },
  },
];

describe.each(processes)(
  '[P4/P5 s2] the two-way deployment marker, $name: vendor mode x marker',
  ({ modeOf }) => {
    it.each([
      ['live', true, 'REHEARSAL_DATA_PRESENT'],
      ['rehearsal', false, 'REHEARSAL_MARKER_MISSING'],
      ['live', false, undefined],
      ['rehearsal', true, undefined],
    ] as const)('%s over a marker of %s', async (mode, marker, code) => {
      const check = deploymentMarkerCheck(modeOf(mode), () => Promise.resolve(marker));
      if (code === undefined) {
        await expect(check(NO_DB)).resolves.toBeUndefined();
        return;
      }
      const error = await check(NO_DB).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).codes).toEqual([code]);
    });

    it('a marker that cannot be read ends the boot (it never reads as false)', async () => {
      const check = deploymentMarkerCheck(modeOf('rehearsal'), () =>
        Promise.reject(new Error('no marker row')),
      );
      await expect(check(NO_DB)).rejects.toThrow('no marker row');
    });
  },
);

describe('[P4/P5 s1] OPS_ALERTS_DISABLED is logged at boot when the toggle is off', () => {
  it('a rehearsal with alerts off names the event; alerts on says nothing (control)', () => {
    const off = loadProdCoreConfig(rehearsalSelfHostedEnv()).vendors;
    expect(capabilityNotices('core', off).map((n) => n['event'])).toEqual(['OPS_ALERTS_DISABLED']);
    expect(capabilityNotices('core', off)[0]?.['service']).toBe('core');
    const on = loadProdCoreConfig(liveSelfHostedEnv()).vendors;
    expect(capabilityNotices('core', on)).toEqual([]);
  });
});

describe('[P4/P5 c1] the Valkey password is the valkey_password secret, joined to the URL in memory', () => {
  const secrets = (value: string | undefined): SecretsPort => ({
    getSecret: (name) =>
      name === 'valkey_password' && value !== undefined
        ? Promise.resolve(value)
        : Promise.reject(new SecretNotFoundError(name)),
  });

  it('puts the secret into the URL of the configuration and leaves the rest of it alone', async () => {
    const config = loadProdCoreConfig(liveSelfHostedEnv());
    expect(config.valkeyUrl).toBe('rediss://valkey:6379');
    const wired = await withValkeyPassword(config, secrets('s3cr3t-Vk_pw'));
    expect(new URL(wired.valkeyUrl).password).toBe('s3cr3t-Vk_pw');
    expect(new URL(wired.valkeyUrl).host).toBe('valkey:6379');
    expect(wired.valkeyCaPath).toBe(config.valkeyCaPath);
    expect(wired.postgres).toBe(config.postgres);
    // the loaded configuration itself stays credential-free
    expect(config.valkeyUrl).not.toContain('s3cr3t');
  });

  it('a missing secret ends the boot as SecretNotFoundError naming the secret, never the URL', async () => {
    const config = loadProdCoreConfig(liveSelfHostedEnv());
    const error = await withValkeyPassword(config, secrets(undefined)).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SecretNotFoundError);
    expect(String(error)).toContain('valkey_password');
    expect(String(error)).not.toContain('valkey:6379');
  });
});

describe('[P4/P5 s2][P4/P5 c1] both production entries use the shared rules (no private copy)', () => {
  const entry = (file: string): string => readFileSync(join(SRC, file), 'utf8');

  it.each(['server-prod.ts', 'ops-server-prod.ts'])(
    '%s runs the shared marker check on its own vendor mode and joins the Valkey password in memory',
    (file) => {
      const source = entry(file);
      expect(source).toMatch(
        /bootChecks: deploymentMarkerCheck\((config\.deployment|deployment)\.vendorMode\)/,
      );
      expect(source).toContain('withValkeyPassword(');
      expect(source).not.toContain('assertNoRehearsalData');
      expect(source).not.toContain('KyselyDeploymentMarker');
    },
  );
});
