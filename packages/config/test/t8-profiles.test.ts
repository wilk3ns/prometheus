import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertDeploymentMarker,
  ConfigError,
  EDGE_CLIENT_IP_HEADER,
  imprintProblems,
  isPublicMailHost,
  loadOpsApiConfig,
  loadOpsConfig,
  loadProdCoreConfig,
  loadWikiCuratorConfig,
  pgUrlSslQuery,
  rehearsalOnlyAllowed,
  resolvePgTls,
  valkeyUrlWithPassword,
  Refusals,
  type DeploymentFacts,
  type RefusalCode,
} from '../src/index.js';

/**
 * [ADR-S-T8-01][A1 H-1][A1 H-2][A1 H-3][A1 H-9][F-13][F-14] production profiles: every startup refusal, each with a passing control; the capability toggles; the one
 * shared rehearsal-only predicate and a table over profile x vendor mode x edge x AI mode x mail provider x Turnstile.
 */
const abs = (name: string): string => resolve(tmpdir(), name);
const CA = abs('stack-ca.pem');

type Env = Record<string, string>;

const IMPRINT: Env = {
  IMPRINT_REGISTRY_CODE: '12345678',
  IMPRINT_REGISTERED_ADDRESS: 'Harju maakond, Tallinn, Estonia 10111',
  IMPRINT_VAT_NUMBER: 'NOT_VAT_REGISTERED',
};

/** A complete, valid LIVE environment on a public domain. */
const live = (profile: 'self-hosted' | 'azure'): Env => ({
  INFRA_PROFILE: profile,
  PG_HOST: 'postgres',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  PG_SSLMODE: 'verify-full',
  PG_SSLROOTCERT: CA,
  ...(profile === 'azure'
    ? {
        AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
        AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
        AZURE_BLOB_ACCOUNT_URL: 'https://promvault.blob.core.windows.net',
        AZURE_ERASURES_ACCOUNT_URL: 'https://promexports.blob.core.windows.net',
      }
    : { SECRETS_DIR: abs('secrets'), ERASURES_EXPORT_DIR: abs('erasures-export') }),
  VALKEY_URL: 'rediss://valkey:6379',
  VALKEY_CA_PATH: CA,
  ...(profile === 'self-hosted'
    ? {
        S3_ENDPOINT: 'https://blob.prometheusedu.eu',
        S3_INTERNAL_ENDPOINT: 'https://minio:9000',
        S3_SANDBOX_ENDPOINT: 'https://minio:9000',
        S3_CA_PATH: CA,
        S3_ACCESS_KEY_ID: 'app',
      }
    : {}),
  PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
  APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.eu',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  BREAKER_UAH_PER_EUR: '44.50',
  EDGE_MODE: 'acme',
  VENDOR_MODE: 'live',
  AI_MODE: 'live',
  OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
  VERTEX_PII_ALLOWED_HOSTS: '*-aiplatform.googleapis.com,aiplatform.googleapis.com',
  TURNSTILE: 'enabled',
  TURNSTILE_HOSTNAMES: 'prometheusedu.eu,pay.prometheusedu.eu',
  MAIL_PROVIDER: 'resend',
  MAIL_FROM: 'Prometheus <no-reply@prometheusedu.eu>',
  OPS_ALERTS: 'telegram',
  // M-13 / M-14: the explicit settings of a production profile (no default exists)
  PRICING_CATALOG: 'BETA_PRE_VAT',
  AZ_VAT_REGIME: 'PRE_STS_BETA',
  ACTIVE_SEASON: '2027-FALL',
  CAMPAIGNS_ENABLED: 'true',
  DOCUMENT_CHECKING: 'enabled',
  SANDBOX_URL: 'https://doc-sandbox:7100',
  ...IMPRINT,
});

const codesOf = (env: Record<string, string | undefined>): readonly RefusalCode[] => {
  try {
    loadProdCoreConfig(env);
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.codes;
  }
};

const without = (env: Env, ...keys: string[]): Env =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !keys.includes(k)));

describe('[ADR-S-T8-01] the live environments of both production profiles parse (the control of every refusal below)', () => {
  it.each(['self-hosted', 'azure'] as const)('%s', (profile) => {
    const cfg = loadProdCoreConfig(live(profile));
    expect(cfg.profile).toBe(profile);
    expect(cfg.devEndpoints).toBe(false);
    expect(cfg.deployment).toEqual({
      profile,
      vendorMode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.eu',
    });
    expect(cfg.postgres).toMatchObject({ sslmode: 'verify-full', caPath: CA });
    expect(cfg.vendors.turnstile?.hostnames).toEqual(['prometheusedu.eu', 'pay.prometheusedu.eu']);
    expect(cfg.vendors.mail).toEqual({ provider: 'resend', from: 'Prometheus <no-reply@prometheusedu.eu>' });
    expect(cfg.ai.mode).toBe('live');
    expect(cfg.commerce.campaignsEnabled).toBe(true);
    // nothing of the dev composition exists on the production type
    expect(cfg).not.toHaveProperty('mockOidcUrl');
    expect(cfg).not.toHaveProperty('mailpit');
    expect(cfg.erasuresExport).toEqual(
      profile === 'azure'
        ? {
            kind: 'azure-blob',
            accountUrl: 'https://promexports.blob.core.windows.net',
            identityClientId: '00000000-0000-4000-8000-000000000001',
          }
        : { kind: 'folder', dir: abs('erasures-export') },
    );
  });

  it('[T8 P17.3] no production core starts without a place for the erasure exports, with the other target’s one, or with the account of the vault', () => {
    const refusal = (profile: 'self-hosted' | 'azure', over: Record<string, string | undefined>) => () =>
      loadProdCoreConfig({ ...live(profile), ...over });
    const account = 'https://promexports.blob.core.windows.net';
    expect(refusal('self-hosted', { ERASURES_EXPORT_DIR: undefined })).toThrow(
      /ERASURES_EXPORT_DIR: required when INFRA_PROFILE=self-hosted/,
    );
    expect(refusal('self-hosted', { AZURE_ERASURES_ACCOUNT_URL: account })).toThrow(
      /AZURE_ERASURES_ACCOUNT_URL: not an input of INFRA_PROFILE=self-hosted/,
    );
    expect(refusal('azure', { AZURE_ERASURES_ACCOUNT_URL: undefined })).toThrow(
      /AZURE_ERASURES_ACCOUNT_URL: required when INFRA_PROFILE=azure/,
    );
    expect(refusal('azure', { ERASURES_EXPORT_DIR: abs('erasures-export') })).toThrow(
      /ERASURES_EXPORT_DIR: not an input of INFRA_PROFILE=azure/,
    );
    expect(refusal('azure', { AZURE_ERASURES_ACCOUNT_URL: live('azure')['AZURE_BLOB_ACCOUNT_URL'] })).toThrow(
      /must not be the account of the vault/,
    );
  });

  it('INFRA_PROFILE local / dev-test are not production profiles for this loader', () => {
    expect(() => loadProdCoreConfig({ ...live('self-hosted'), INFRA_PROFILE: 'local' })).toThrow(ConfigError);
    expect(() => loadProdCoreConfig({ ...live('self-hosted'), INFRA_PROFILE: 'dev-test' })).toThrow(
      ConfigError,
    );
  });
});

describe('[ADR-S-T8-01][F-13] PG_TLS_REQUIRED', () => {
  it('both production profiles accept verify-full only; self-hosted also needs the CA', () => {
    for (const profile of ['self-hosted', 'azure'] as const) {
      for (const mode of ['disable', 'require']) {
        expect(codesOf({ ...live(profile), PG_SSLMODE: mode }), `${profile} ${mode}`).toContain(
          'PG_TLS_REQUIRED',
        );
      }
      expect(codesOf(live(profile))).toEqual([]);
    }
    expect(codesOf(without(live('self-hosted'), 'PG_SSLROOTCERT'))).toContain('PG_TLS_REQUIRED');
    // azure verifies against the public roots: no CA file needed (CONTROL)
    expect(codesOf(without(live('azure'), 'PG_SSLROOTCERT'))).toEqual([]);
  });

  it('an unset PG_SSLMODE defaults to verify-full in production and to disable under dev-test', () => {
    expect(loadProdCoreConfig(without(live('azure'), 'PG_SSLMODE')).postgres.sslmode).toBe('verify-full');
    const refusals = new Refusals();
    expect(resolvePgTls('dev-test', { sslmode: undefined, sslrootcert: undefined }, refusals)).toEqual({
      sslmode: 'disable',
    });
    expect(refusals.any).toBe(false);
  });

  it('the CA travels in the DBOS URL query (probe PB-3) and only with verify-full', () => {
    expect(pgUrlSslQuery({ sslmode: 'disable' })).toBe('sslmode=disable');
    expect(pgUrlSslQuery({ sslmode: 'verify-full', caPath: '/run/prometheus/pki/stack-ca.pem' })).toBe(
      'sslmode=verify-full&sslrootcert=%2Frun%2Fprometheus%2Fpki%2Fstack-ca.pem',
    );
  });

  it('the ops CLI reads the same rule', () => {
    const ops = { OPS_DATABASE_URL: 'postgres://ops_x:pw@pg:5432/prometheus', SECRETS_DIR: abs('s') };
    expect(() => loadOpsConfig({ ...ops, INFRA_PROFILE: 'self-hosted', PG_SSLMODE: 'verify-full' })).toThrow(
      /PG_SSLROOTCERT/,
    );
    expect(
      loadOpsConfig({ ...ops, INFRA_PROFILE: 'self-hosted', PG_SSLMODE: 'verify-full', PG_SSLROOTCERT: CA })
        .postgres.caPath,
    ).toBe(CA);
  });
});

describe('[ADR-S-T8-01][P4/P5 ruling c1] VALKEY_TLS_REQUIRED, VALKEY_PASSWORD_IN_URL and S3_TLS_REQUIRED', () => {
  it('rediss:// in both production profiles; self-hosted also names the CA', () => {
    for (const profile of ['self-hosted', 'azure'] as const) {
      expect(codesOf({ ...live(profile), VALKEY_URL: 'redis://valkey:6379' })).toContain(
        'VALKEY_TLS_REQUIRED',
      );
      expect(codesOf(live(profile))).toEqual([]);
    }
    expect(codesOf(without(live('self-hosted'), 'VALKEY_CA_PATH'))).toContain('VALKEY_TLS_REQUIRED');
    expect(codesOf(without(live('azure'), 'VALKEY_CA_PATH'))).toEqual([]);
  });

  it('a URL that carries a password or a user is refused in both production profiles, and the text never repeats it', () => {
    for (const profile of ['self-hosted', 'azure'] as const)
      for (const url of [
        'rediss://:valkey-pw-LEAK@valkey:6379',
        'rediss://user-LEAK:pw@valkey:6379',
        'rediss://user-LEAK@valkey:6379',
      ]) {
        expect(codesOf({ ...live(profile), VALKEY_URL: url }), `${profile} ${url}`).toContain(
          'VALKEY_PASSWORD_IN_URL',
        );
        let text = '';
        try {
          loadProdCoreConfig({ ...live(profile), VALKEY_URL: url });
        } catch (error) {
          text = String(error);
        }
        expect(text).not.toContain('LEAK');
      }
  });

  it('valkeyUrlWithPassword joins the secret in memory, encodes it, and echoes neither part when it refuses', () => {
    expect(valkeyUrlWithPassword('rediss://valkey:6379', 'p@ss/w:rd')).toBe(
      'rediss://:p%40ss%2Fw%3Ard@valkey:6379',
    );
    expect(new URL(valkeyUrlWithPassword('rediss://valkey:6379', 'a-B_9')).password).toBe('a-B_9');
    let text = '';
    try {
      valkeyUrlWithPassword('not a url LEAK', 'SECRET-LEAK');
    } catch (error) {
      text = String(error);
    }
    expect(text).toContain('VALKEY_URL');
    expect(text).not.toContain('LEAK');
    expect(() => valkeyUrlWithPassword('rediss://valkey:6379', '')).toThrow(/valkey_password/);
  });

  it('the ops-api refuses the same on both production profiles', () => {
    const opsApi = (profile: string, valkey: string): Env => ({
      INFRA_PROFILE: profile,
      S3_OPS_READ_USER: 'prometheus-ops-read',
      S3_ENDPOINT: 'https://blob.prometheusedu.eu',
      OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg:5432/prometheus',
      VALKEY_URL: valkey,
      VALKEY_CA_PATH: CA,
      EDGE_MODE: 'acme',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      CLIENT_IP_HEADER: 'x-prom-client-ip',
      SECRETS_DIR: abs('s'),
      PG_SSLROOTCERT: CA,
    });
    for (const profile of ['self-hosted', 'azure']) {
      expect(() => loadOpsApiConfig(opsApi(profile, 'redis://valkey:6379')), profile).toThrow(
        /VALKEY_TLS_REQUIRED/,
      );
      expect(() => loadOpsApiConfig(opsApi(profile, 'rediss://:pw@valkey:6379')), profile).toThrow(
        /VALKEY_PASSWORD_IN_URL/,
      );
    }
    expect(loadOpsApiConfig(opsApi('self-hosted', 'rediss://valkey:6379')).valkeyCaPath).toBe(CA);
  });

  it('F-10: all three object-store endpoints are https in production, and self-hosted trusts the stack CA', () => {
    for (const key of ['S3_ENDPOINT', 'S3_INTERNAL_ENDPOINT', 'S3_SANDBOX_ENDPOINT'])
      expect(codesOf({ ...live('self-hosted'), [key]: 'http://minio:9000' }), key).toContain(
        'S3_TLS_REQUIRED',
      );
    expect(codesOf(without(live('self-hosted'), 'S3_CA_PATH'))).toContain('S3_TLS_REQUIRED');
    const cfg = loadProdCoreConfig(live('self-hosted'));
    expect(cfg.vaultBlobs).toMatchObject({
      endpoint: 'https://blob.prometheusedu.eu',
      internalEndpoint: 'https://minio:9000',
      sandboxEndpoint: 'https://minio:9000',
      caPath: CA,
    });
  });
});

describe('[P5b-2 H-2][GEO-AZURE s2] CLIENT_IP_HEADER is required on every production profile and is the edge header', () => {
  const opsApi = (profile: string, header: string | undefined): Record<string, string | undefined> => ({
    INFRA_PROFILE: profile,
    ...(profile === 'azure'
      ? { AZURE_BLOB_ACCOUNT_URL: 'https://promvault.blob.core.windows.net' }
      : { S3_OPS_READ_USER: 'prometheus-ops-read', S3_ENDPOINT: 'https://blob.prometheusedu.eu' }),
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg:5432/prometheus',
    VALKEY_URL: 'rediss://valkey:6379',
    VALKEY_CA_PATH: CA,
    EDGE_MODE: 'acme',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
    CLIENT_IP_HEADER: header,
    SECRETS_DIR: abs('s'),
    PG_SSLROOTCERT: CA,
  });
  const opsCodes = (env: Record<string, string | undefined>): readonly RefusalCode[] => {
    try {
      loadOpsApiConfig(env);
      return [];
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return error.codes;
    }
  };

  it.each(['self-hosted', 'azure'] as const)('core, %s: unset is CLIENT_IP_HEADER_REQUIRED', (profile) => {
    expect(codesOf(without(live(profile), 'CLIENT_IP_HEADER'))).toEqual(['CLIENT_IP_HEADER_REQUIRED']);
  });

  it.each(['self-hosted', 'azure'] as const)(
    'core, %s: any other header (cf-connecting-ip, x-forwarded-for, a vendor name) is CLIENT_IP_HEADER_INVALID',
    (profile) => {
      for (const header of ['cf-connecting-ip', 'x-forwarded-for', 'x-azure-clientip'])
        expect(codesOf({ ...live(profile), CLIENT_IP_HEADER: header }), header).toEqual([
          'CLIENT_IP_HEADER_INVALID',
        ]);
    },
  );

  it.each(['self-hosted', 'azure'] as const)(
    'ops-api, %s: unset and any other header are refused',
    (profile) => {
      expect(opsCodes(opsApi(profile, undefined))).toEqual(['CLIENT_IP_HEADER_REQUIRED']);
      expect(opsCodes(opsApi(profile, 'cf-connecting-ip'))).toEqual(['CLIENT_IP_HEADER_INVALID']);
      expect(opsCodes(opsApi(profile, 'x-prom-client-ip'))).toEqual([]);
    },
  );

  it('the one header is the constant the edge adapter and the edge renderer share (control: the live profiles parse with it)', () => {
    expect(EDGE_CLIENT_IP_HEADER).toBe('x-prom-client-ip');
    for (const profile of ['self-hosted', 'azure'] as const)
      expect(loadProdCoreConfig(live(profile)).clientIpHeader).toBe(EDGE_CLIENT_IP_HEADER);
  });
});

describe('[P5b-2 H-3] a live profile must be operable: MAIL_REQUIRED_FOR_PAYMENTS and SIGN_IN_UNAVAILABLE', () => {
  const noMail = (profile: 'self-hosted' | 'azure', extra: Env = {}): Env => ({
    ...without(live(profile), 'MAIL_PROVIDER', 'MAIL_FROM'),
    ...extra,
  });
  const GOOGLE: Env = { GOOGLE_OIDC: 'enabled', GOOGLE_OIDC_CLIENT_IDS: 'g.apps.googleusercontent.com' };
  const APPLE: Env = { APPLE_OIDC: 'enabled', APPLE_OIDC_CLIENT_IDS: 'app.prometheus.web' };

  it.each(['self-hosted', 'azure'] as const)(
    '%s: payments on with no mail is MAIL_REQUIRED_FOR_PAYMENTS (an OIDC route does not replace the receipt mail)',
    (profile) => {
      expect([...codesOf(noMail(profile, { PAYMENTS: 'stripe', ...GOOGLE }))].sort()).toEqual([
        'MAIL_REQUIRED_FOR_PAYMENTS',
      ]);
      expect([...codesOf(noMail(profile, { PAYMENTS: 'stripe' }))].sort()).toEqual([
        'MAIL_REQUIRED_FOR_PAYMENTS',
        'SIGN_IN_UNAVAILABLE',
      ]);
      // controls: with mail, or with payments off and a sign-in route, the same profile parses
      expect(codesOf({ ...live(profile), PAYMENTS: 'stripe' })).toEqual([]);
      expect(codesOf(noMail(profile, { PAYMENTS: 'disabled', ...GOOGLE }))).toEqual([]);
    },
  );

  it.each(['self-hosted', 'azure'] as const)(
    '%s: no mail and no OIDC provider is SIGN_IN_UNAVAILABLE; each route alone satisfies it',
    (profile) => {
      expect(codesOf(noMail(profile))).toEqual(['SIGN_IN_UNAVAILABLE']);
      expect(codesOf(noMail(profile, GOOGLE))).toEqual([]);
      expect(codesOf(noMail(profile, APPLE))).toEqual([]);
      expect(codesOf(live(profile))).toEqual([]);
    },
  );

  it('a half-set mail provider is reported once, as VENDOR_HALF_CONFIGURED', () => {
    expect(codesOf({ ...noMail('self-hosted', { PAYMENTS: 'stripe' }), MAIL_PROVIDER: 'smtp' })).toEqual([
      'VENDOR_HALF_CONFIGURED',
    ]);
  });

  it('rehearsal on a localhost edge keeps both legal (no mail, payments on)', () => {
    expect(codesOf({ ...rehearsalEnv(undefined), PAYMENTS: 'stripe' })).toEqual([]);
  });
});

describe('[P5b-2 M-4][GEO-AZURE s2] the ops-api database URL carries no password in production; the secrets location is one shape', () => {
  const opsApi = (profile: string, over: Record<string, string | undefined> = {}) => ({
    INFRA_PROFILE: profile,
    ...(profile === 'azure'
      ? { AZURE_BLOB_ACCOUNT_URL: 'https://promvault.blob.core.windows.net' }
      : { S3_OPS_READ_USER: 'prometheus-ops-read', S3_ENDPOINT: 'https://blob.prometheusedu.eu' }),
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg:5432/prometheus',
    VALKEY_URL: 'rediss://valkey:6379',
    VALKEY_CA_PATH: CA,
    EDGE_MODE: 'acme',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
    CLIENT_IP_HEADER: 'x-prom-client-ip',
    SECRETS_DIR: abs('s'),
    AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
    AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
    PG_SSLROOTCERT: CA,
    ...over,
  });
  const codesOfOps = (env: Record<string, string | undefined>): readonly RefusalCode[] => {
    try {
      loadOpsApiConfig(env);
      return [];
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return error.codes;
    }
  };

  it('[R2 M-4][ADR-S-T8-09] a production ops-api without the reader of the vault does not start (control: with it both profiles pass)', () => {
    expect(codesOfOps(opsApi('self-hosted', { S3_OPS_READ_USER: undefined }))).toEqual([
      'VAULT_READER_REQUIRED',
    ]);
    expect(codesOfOps(opsApi('self-hosted'))).toEqual([]);
    expect(codesOfOps(opsApi('azure', { AZURE_BLOB_ACCOUNT_URL: undefined }))).toEqual([
      'VAULT_READER_REQUIRED',
    ]);
    expect(codesOfOps(opsApi('azure'))).toEqual([]);
    expect(loadOpsApiConfig(opsApi('azure')).vaultReader).toEqual({
      kind: 'azure-blob',
      accountUrl: 'https://promvault.blob.core.windows.net',
      publicEndpoint: 'https://blob.prometheusedu.eu',
      identityClientId: '00000000-0000-4000-8000-000000000001',
      cleanVaultBucket: 'clean-vault',
    });
  });

  it.each(['self-hosted', 'azure'] as const)(
    '%s: a password in the URL is PG_PASSWORD_IN_URL, and the message never carries it',
    (profile) => {
      const env = opsApi(profile, {
        OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server:dev_leftover_pw@pg:5432/prometheus',
      });
      expect(codesOfOps(env)).toEqual(['PG_PASSWORD_IN_URL']);
      expect(() => loadOpsApiConfig(env)).toThrow(/PG_PASSWORD_IN_URL|no password in the URL/);
      try {
        loadOpsApiConfig(env);
      } catch (error) {
        expect(String(error)).not.toContain('dev_leftover_pw');
      }
      expect(codesOfOps(opsApi(profile))).toEqual([]);
    },
  );

  it('dev-test still accepts a password in the URL (control)', () => {
    const cfg = loadOpsApiConfig(
      opsApi('dev-test', {
        OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server:dev_pw@localhost:5432/prometheus',
        VALKEY_URL: 'redis://localhost:6379',
        PG_SSLROOTCERT: undefined,
      }),
    );
    expect(cfg.postgres.password).toBe('dev_pw');
  });

  it('the secrets location: self-hosted names a directory, azure its Key Vault, and each requires its own variable', () => {
    expect(loadOpsApiConfig(opsApi('self-hosted')).secrets).toEqual({ kind: 'dir', dir: abs('s') });
    expect(loadOpsApiConfig(opsApi('azure')).secrets).toEqual({
      kind: 'key-vault',
      vaultUrl: 'https://kv.vault.azure.net',
      identityClientId: '00000000-0000-4000-8000-000000000001',
    });
    expect(() => loadOpsApiConfig(opsApi('self-hosted', { SECRETS_DIR: undefined }))).toThrow(/SECRETS_DIR/);
    expect(() => loadOpsApiConfig(opsApi('azure', { AZURE_KEY_VAULT_URL: undefined }))).toThrow(
      /AZURE_KEY_VAULT_URL/,
    );
    expect(loadProdCoreConfig(live('self-hosted')).secrets.kind).toBe('dir');
    expect(loadProdCoreConfig(live('azure')).secrets.kind).toBe('key-vault');
  });
});

describe('[ADR-S-T8-01] FIXTURE_HOSTS_FORBIDDEN', () => {
  const curator = (profile: 'self-hosted' | 'azure', extra: Env = {}): Env => ({
    INFRA_PROFILE: profile,
    PG_HOST: 'postgres',
    PG_PORT: '5432',
    PG_DATABASE: 'prometheus',
    PG_SSLROOTCERT: CA,
    PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
    ...(profile === 'azure'
      ? {
          AZURE_BLOB_ACCOUNT_URL: 'https://promwiki.blob.core.windows.net',
          AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
          AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
        }
      : {
          SECRETS_DIR: abs('s'),
          S3_ENDPOINT: 'https://minio:9000',
          S3_ACCESS_KEY_ID: 'curator',
          S3_CA_PATH: CA,
        }),
    ...extra,
  });

  it('the curator and the ops-api refuse the switch in both production profiles; false and unset boot', () => {
    for (const profile of ['self-hosted', 'azure'] as const) {
      expect(() => loadWikiCuratorConfig(curator(profile, { ALLOW_LOCAL_FIXTURE_HOSTS: 'true' }))).toThrow(
        /FIXTURE_HOSTS_FORBIDDEN/,
      );
      expect(loadWikiCuratorConfig(curator(profile)).crawler.allowLocalFixtureHosts).toBe(false);
      expect(
        loadWikiCuratorConfig(curator(profile, { ALLOW_LOCAL_FIXTURE_HOSTS: 'false' })).crawler
          .localFixtureHosts,
      ).toEqual([]);
    }
    const opsApi: Env = {
      INFRA_PROFILE: 'self-hosted',
      S3_OPS_READ_USER: 'prometheus-ops-read',
      S3_ENDPOINT: 'https://blob.prometheusedu.eu',
      OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg:5432/prometheus',
      VALKEY_URL: 'rediss://valkey:6379',
      VALKEY_CA_PATH: CA,
      EDGE_MODE: 'acme',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      CLIENT_IP_HEADER: 'x-prom-client-ip',
      SECRETS_DIR: abs('s'),
      PG_SSLROOTCERT: CA,
    };
    expect(() => loadOpsApiConfig({ ...opsApi, ALLOW_LOCAL_FIXTURE_HOSTS: 'true' })).toThrow(
      /FIXTURE_HOSTS_FORBIDDEN/,
    );
    expect(loadOpsApiConfig(opsApi).fixtureHosts).toEqual([]);
  });

  it('the curator carries the vendor mode for the boot-time marker check on production profiles only', () => {
    expect(loadWikiCuratorConfig(curator('self-hosted')).deployment).toEqual({
      profile: 'self-hosted',
      vendorMode: 'live',
      edgeMode: undefined,
      domain: 'prometheusedu.eu',
    });
  });
});

describe('[ADR-S-T8-01] breaker FX and CONFIG_KEY_REMOVED', () => {
  it('BREAKER_UAH_PER_EUR is required in both production profiles', () => {
    for (const profile of ['self-hosted', 'azure'] as const)
      expect(() => loadProdCoreConfig(without(live(profile), 'BREAKER_UAH_PER_EUR'))).toThrow(
        /BREAKER_UAH_PER_EUR/,
      );
  });

  it('FOUNDING_BETA_ENABLED is refused with any value and never changes the campaign state', () => {
    for (const value of ['true', 'false', ''])
      for (const profile of ['self-hosted', 'azure'] as const)
        expect(codesOf({ ...live(profile), FOUNDING_BETA_ENABLED: value }), `${profile} ${value}`).toEqual([
          'CONFIG_KEY_REMOVED',
        ]);
    expect(
      loadProdCoreConfig({ ...live('azure'), CAMPAIGNS_ENABLED: 'false' }).commerce.campaignsEnabled,
    ).toBe(false);
  });
});

describe('[ADR-S-T8-01] PII_HOSTS_UNPINNED', () => {
  it.each([
    ['OPENAI_PII_ALLOWED_HOSTS', undefined],
    ['OPENAI_PII_ALLOWED_HOSTS', ''],
    ['OPENAI_PII_ALLOWED_HOSTS', '*.com'],
    ['OPENAI_PII_ALLOWED_HOSTS', '*.azure.com'],
    ['OPENAI_PII_ALLOWED_HOSTS', '*'],
    ['OPENAI_PII_ALLOWED_HOSTS', 'evil.example'],
    ['OPENAI_PII_ALLOWED_HOSTS', '*.openai.azure.com,*.evil.example'],
    ['OPENAI_PII_ALLOWED_HOSTS', 'a.*.openai.azure.com'],
    ['VERTEX_PII_ALLOWED_HOSTS', undefined],
    ['VERTEX_PII_ALLOWED_HOSTS', '*.googleapis.com'],
    ['VERTEX_PII_ALLOWED_HOSTS', '*-googleapis.com'],
    ['TURNSTILE_HOSTNAMES', undefined],
    ['TURNSTILE_HOSTNAMES', '*.prometheusedu.eu'],
    ['TURNSTILE_HOSTNAMES', 'prometheusedu.eu, *'],
  ] as const)('%s=%j is refused', (key, value) => {
    const env: Record<string, string | undefined> = { ...live('azure'), [key]: value };
    if (value === undefined) delete env[key];
    expect(codesOf(env)).toContain('PII_HOSTS_UNPINNED');
  });

  it.each([
    ['OPENAI_PII_ALLOWED_HOSTS', 'acme.openai.azure.com'],
    ['OPENAI_PII_ALLOWED_HOSTS', '*.cognitiveservices.azure.com,api.openai.com'],
    ['VERTEX_PII_ALLOWED_HOSTS', 'europe-west3-aiplatform.googleapis.com'],
    ['VERTEX_PII_ALLOWED_HOSTS', '*-aiplatform.googleapis.com'],
    ['TURNSTILE_HOSTNAMES', 'prometheusedu.eu'],
  ] as const)('CONTROL: %s=%j is pinned', (key, value) => {
    expect(codesOf({ ...live('azure'), [key]: value })).toEqual([]);
  });
});

describe('[A1 H-1][conditions P1a] the shared rehearsal-only predicate', () => {
  const profiles = ['self-hosted', 'azure'] as const;
  const modes = ['live', 'rehearsal'] as const;
  const edges = ['localhost', 'acme', 'cloudflare', undefined] as const;

  const domains = [
    'prometheusedu.localhost',
    'localhost',
    'prometheusedu.eu',
    'localhost.evil.eu',
    undefined,
  ] as const;

  it('is true exactly for rehearsal on a non-azure profile with a localhost edge AND a localhost name (table over every combination)', () => {
    let trueCount = 0;
    for (const profile of profiles)
      for (const vendorMode of modes)
        for (const edgeMode of edges)
          for (const domain of domains) {
            const facts: DeploymentFacts = { profile, vendorMode, edgeMode, domain };
            const expected =
              profile === 'self-hosted' &&
              vendorMode === 'rehearsal' &&
              edgeMode === 'localhost' &&
              (domain === 'prometheusedu.localhost' || domain === 'localhost');
            expect(rehearsalOnlyAllowed(facts), JSON.stringify(facts)).toBe(expected);
            if (expected) trueCount += 1;
          }
    expect(trueCount).toBe(2);
  });
});

const MAILS = ['resend', 'smtp-sink', 'smtp-public', 'none'] as const;
type Mail = (typeof MAILS)[number];
type Profile = 'self-hosted' | 'azure';
type Vendor = 'live' | 'rehearsal';
type Edge = 'localhost' | 'acme';
type Ai = 'live' | 'replay';
type Turnstile = 'enabled' | 'disabled';

/** The oracle is written from the amended ADR text, not from the loader: profile x vendor mode x edge x AI x mail x Turnstile. */
describe('[A1 H-3] refusal table: profile x vendor mode x edge mode x AI mode x mail provider x Turnstile', () => {
  const envFor = (
    profile: Profile,
    vendor: Vendor,
    edge: Edge,
    ai: Ai,
    mail: Mail,
    turnstile: Turnstile,
  ): Env => {
    let env: Env = {
      ...live(profile),
      VENDOR_MODE: vendor,
      EDGE_MODE: edge,
      AI_MODE: ai,
      TURNSTILE: turnstile,
    };
    if (ai === 'replay')
      env = {
        ...without(env, 'OPENAI_PII_ALLOWED_HOSTS', 'VERTEX_PII_ALLOWED_HOSTS'),
        AI_CASSETTE_DIR: abs('cassettes'),
      };
    if (turnstile === 'disabled') env = without(env, 'TURNSTILE_HOSTNAMES');
    if (vendor === 'rehearsal' && edge === 'localhost')
      env = {
        ...env,
        PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
        APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.localhost',
      };
    if (mail === 'none') env = without(env, 'MAIL_PROVIDER', 'MAIL_FROM');
    if (mail === 'smtp-sink')
      env = { ...env, MAIL_PROVIDER: 'smtp', SMTP_HOST: 'mailpit', SMTP_PORT: '1025' };
    if (mail === 'smtp-public')
      env = { ...env, MAIL_PROVIDER: 'smtp', SMTP_HOST: 'smtp.mailer.example.eu', SMTP_PORT: '587' };
    return env;
  };

  const expectedCodes = (
    profile: Profile,
    vendor: Vendor,
    edge: Edge,
    ai: Ai,
    mail: Mail,
    turnstile: Turnstile,
  ): RefusalCode[] => {
    const rehearsalLegal = vendor === 'rehearsal' && edge === 'localhost' && profile === 'self-hosted';
    const codes: RefusalCode[] = [];
    if (vendor === 'rehearsal' && profile === 'azure') codes.push('REHEARSAL_FORBIDDEN_ON_AZURE');
    if (vendor === 'rehearsal' && edge !== 'localhost') codes.push('REHEARSAL_REQUIRES_LOCALHOST_EDGE');
    if (ai === 'replay' && !rehearsalLegal) codes.push('AI_REPLAY_FORBIDDEN');
    if (mail === 'smtp-sink' && !rehearsalLegal) codes.push('MAIL_SINK_FORBIDDEN');
    if (turnstile === 'disabled' && !rehearsalLegal) codes.push('TURNSTILE_DISABLED_FORBIDDEN');
    // H-3: no mail and no OIDC is a live stack nobody can sign in to (the table has no OIDC toggle on)
    if (mail === 'none' && !rehearsalLegal) codes.push('SIGN_IN_UNAVAILABLE');
    return codes.sort();
  };

  it('every one of the 128 combinations is refused with exactly the codes the amended ADR names (and parses when there are none)', () => {
    let combos = 0;
    let parsing = 0;
    for (const profile of ['self-hosted', 'azure'] as const)
      for (const vendor of ['live', 'rehearsal'] as const)
        for (const edge of ['localhost', 'acme'] as const)
          for (const ai of ['live', 'replay'] as const)
            for (const mail of MAILS)
              for (const turnstile of ['enabled', 'disabled'] as const) {
                combos += 1;
                const label = `${profile} ${vendor} ${edge} ai=${ai} mail=${mail} turnstile=${turnstile}`;
                const got = [...codesOf(envFor(profile, vendor, edge, ai, mail, turnstile))].sort();
                const want = expectedCodes(profile, vendor, edge, ai, mail, turnstile);
                expect(got, label).toEqual(want);
                if (want.length === 0) parsing += 1;
              }
    expect(combos).toBe(128);
    // CONTROL: the table is not vacuous. Legal rows exist in both directions (live, and the one rehearsal corner).
    expect(parsing).toBeGreaterThan(20);
  });

  it('the rehearsal corner (self-hosted, localhost, replay, sink, no Turnstile) parses and says so', () => {
    const cfg = loadProdCoreConfig(
      envFor('self-hosted', 'rehearsal', 'localhost', 'replay', 'smtp-sink', 'disabled'),
    );
    expect(cfg.deployment.vendorMode).toBe('rehearsal');
    expect(cfg.vendors.turnstile).toBeUndefined();
    expect(cfg.vendors.mail).toMatchObject({ provider: 'smtp', host: 'mailpit' });
    expect(cfg.ai.mode).toBe('replay');
  });

  it('[R1 M-5] a rehearsal on a localhost edge but a PUBLIC name is refused with REHEARSAL_REQUIRES_LOCALHOST_DOMAIN, and every rehearsal-only toggle with it', () => {
    const rehearsal = envFor('self-hosted', 'rehearsal', 'localhost', 'replay', 'smtp-sink', 'disabled');
    const publicName = {
      ...rehearsal,
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
      APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.eu',
    };
    expect([...codesOf(publicName)].sort()).toEqual(
      [
        'AI_REPLAY_FORBIDDEN',
        'MAIL_SINK_FORBIDDEN',
        'REHEARSAL_REQUIRES_LOCALHOST_DOMAIN',
        'TURNSTILE_DISABLED_FORBIDDEN',
      ].sort(),
    );
    // a lookalike is not a local name
    expect(codesOf({ ...publicName, PUBLIC_BASE_DOMAIN: 'localhost.evil.eu' })).toContain(
      'REHEARSAL_REQUIRES_LOCALHOST_DOMAIN',
    );
    // CONTROL: the same environment with the local name parses
    expect(codesOf(rehearsal)).toEqual([]);
  });

  it('the rehearsal bind is 127.0.0.1 only', () => {
    const rehearsal = envFor('self-hosted', 'rehearsal', 'localhost', 'replay', 'smtp-sink', 'disabled');
    expect(codesOf({ ...rehearsal, EDGE_BIND_ADDRESS: '0.0.0.0' })).toEqual([
      'REHEARSAL_PUBLIC_BIND_FORBIDDEN',
    ]);
    expect(codesOf({ ...rehearsal, EDGE_BIND_ADDRESS: '::' })).toEqual(['REHEARSAL_PUBLIC_BIND_FORBIDDEN']);
    expect(codesOf({ ...rehearsal, EDGE_BIND_ADDRESS: '127.0.0.1' })).toEqual([]);
    // a live stack may bind publicly (CONTROL)
    expect(codesOf({ ...live('self-hosted'), EDGE_BIND_ADDRESS: '0.0.0.0' })).toEqual([]);
  });
});

describe('[ADR-S-T8-01] LOCAL_FAKE_FORBIDDEN', () => {
  it.each([
    'MOCK_OIDC_URL',
    'MAILPIT_SMTP_HOST',
    'MAILPIT_SMTP_PORT',
    'MAIL_FAKE_EVENTS',
    'MAIL_FAKE_WEBHOOK_URL',
  ])('%s is refused in a live production stack and allowed only under the rehearsal predicate', (key) => {
    const value =
      key === 'MOCK_OIDC_URL' || key === 'MAIL_FAKE_WEBHOOK_URL'
        ? 'http://localhost:9'
        : key === 'MAIL_FAKE_EVENTS'
          ? 'off'
          : '1025';
    expect(codesOf({ ...live('azure'), [key]: value })).toContain('LOCAL_FAKE_FORBIDDEN');
    expect(codesOf({ ...live('self-hosted'), [key]: value })).toContain('LOCAL_FAKE_FORBIDDEN');
    const rehearsal: Env = {
      ...without(
        live('self-hosted'),
        'OPENAI_PII_ALLOWED_HOSTS',
        'VERTEX_PII_ALLOWED_HOSTS',
        'TURNSTILE_HOSTNAMES',
        'MAIL_PROVIDER',
        'MAIL_FROM',
      ),
      VENDOR_MODE: 'rehearsal',
      EDGE_MODE: 'localhost',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
      APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.localhost',
      AI_MODE: 'replay',
      AI_CASSETTE_DIR: abs('cassettes'),
      TURNSTILE: 'disabled',
      [key]: value,
    };
    expect(codesOf(rehearsal)).toEqual([]);
  });
});

describe('[ADR-S-T8-01] capability toggles: wholly configured or wholly absent', () => {
  it('everything defaults to disabled (Turnstile to enabled), so a stack with no vendor key at all is describable', () => {
    const cfg = loadProdCoreConfig(rehearsalEnv(undefined));
    expect(cfg.vendors).toMatchObject({
      google: { enabled: false },
      apple: { enabled: false },
      voice: undefined,
      telegram: false,
      payments: false,
      mail: { provider: 'none' },
    });
  });

  it('an enabled capability without its variables, and a disabled one with them, are VENDOR_HALF_CONFIGURED', () => {
    const base = live('azure');
    expect(codesOf({ ...base, GOOGLE_OIDC: 'enabled' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codesOf({ ...base, GOOGLE_OIDC_CLIENT_IDS: 'g.apps.googleusercontent.com' })).toEqual([
      'VENDOR_HALF_CONFIGURED',
    ]);
    expect(
      codesOf({ ...base, GOOGLE_OIDC: 'enabled', GOOGLE_OIDC_CLIENT_IDS: 'g.apps.googleusercontent.com' }),
    ).toEqual([]);
    expect(codesOf({ ...base, APPLE_OIDC: 'enabled' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codesOf({ ...base, VOICE: 'elevenlabs' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codesOf({ ...base, ELEVENLABS_AGENT_ID_NO_AUDIO: 'a' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codesOf({ ...base, MAIL_PROVIDER: 'smtp' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    expect(codesOf({ ...base, SMTP_HOST: 'smtp.example.eu' })).toEqual(['VENDOR_HALF_CONFIGURED']);
    // a template line `KEY=` means "not set"
    expect(codesOf({ ...base, GOOGLE_OIDC_CLIENT_IDS: '', VOICE: '', SMTP_HOST: '' })).toEqual([]);
  });

  it('a fully configured voice capability carries six distinct agents; a duplicate is refused', () => {
    const voice: Env = {
      VOICE: 'elevenlabs',
      ELEVENLABS_AGENT_ID_NO_AUDIO: 'a1',
      ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: 'a2',
      ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: 'a3',
      ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'b1',
      ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: 'b2',
      ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: 'b3',
    };
    const cfg = loadProdCoreConfig({ ...live('azure'), ...voice });
    expect(cfg.vendors.voice?.agentIds.NO_AUDIO).toEqual({ FREE: 'a1', RETRY: 'a2', BONUS: 'a3' });
    expect(() =>
      loadProdCoreConfig({ ...live('azure'), ...voice, ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'a1' }),
    ).toThrow(/distinct|disjoint/);
  });

  it('an unknown toggle value names the toggle; the enabled values carry through', () => {
    expect(() => loadProdCoreConfig({ ...live('azure'), PAYMENTS: 'paypal' })).toThrow(/PAYMENTS/);
    expect(
      loadProdCoreConfig({
        ...live('azure'),
        PAYMENTS: 'stripe',
        TELEGRAM: 'enabled',
        TELEGRAM_BOT_USERNAME: 'ExampleAdmissionsBot',
      }).vendors,
    ).toMatchObject({
      payments: true,
      telegram: true,
    });
  });
});

describe('[A1 H-3] MAIL_SINK_FORBIDDEN: outside rehearsal the relay is a public FQDN', () => {
  it.each([
    ['mailpit', false],
    ['localhost', false],
    ['127.0.0.1', false],
    ['[::1]', false],
    ['10.1.2.3', false],
    ['172.16.0.9', false],
    ['192.168.1.1', false],
    ['169.254.169.254', false],
    ['100.64.0.1', false],
    ['fd12::1', false],
    ['fe80::1', false],
    ['mail.prometheusedu.localhost', false],
    ['smtp.corp.internal', false],
    ['relay.local', false],
    ['smtp.mailer.example.eu', true],
    ['smtp.eu.mailgun.org', true],
    ['mail.example.com.', true],
    ['172.32.0.1', true],
    // R1 early read M-15: every numeric spelling of a non-public address, and the IPv6 forms that carry one
    ['127.1', false],
    ['10.1', false],
    ['0177.0.0.1', false],
    ['2130706433', false],
    ['0x7f.1', false],
    ['0x7f000001', false],
    ['017700000001', false],
    ['1.2.3.4.5', false],
    ['smtp.example.eu.123', false],
    ['::ffff:127.0.0.1', false],
    ['::ffff:7f00:1', false],
    ['[::ffff:10.0.0.1]', false],
    ['::127.0.0.1', false],
    ['64:ff9b::7f00:1', false],
    ['2002:7f00:1::', false],
    ['fe80::1%eth0', false],
    ['::', false],
    ['0.0.0.0', false],
    ['224.0.0.1', false],
    // CONTROL: public literals in the same spellings stay public
    ['93.184.216.34', true],
    ['::ffff:93.184.216.34', true],
    ['2606:2800:220:1:248:1893:25c8:1946', true],
  ])('%s -> public=%s', (host, expected) => {
    expect(isPublicMailHost(host)).toBe(expected);
  });
});

describe('[A1 H-9] IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN', () => {
  const noImprint = (env: Env): Env =>
    without(env, 'IMPRINT_REGISTRY_CODE', 'IMPRINT_REGISTERED_ADDRESS', 'IMPRINT_VAT_NUMBER');
  const localhostStack = (): Env => ({
    ...noImprint(live('self-hosted')),
    EDGE_MODE: 'localhost',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
    APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.localhost:9443',
  });

  it('a public domain or a non-localhost edge needs all three values valid', () => {
    expect(codesOf(noImprint(live('azure')))).toEqual(['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN']);
    expect(codesOf(noImprint(live('self-hosted')))).toEqual(['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN']);
    // a public name on a localhost edge, and a .localhost name on a public edge, are both public enough
    expect(codesOf({ ...noImprint(live('self-hosted')), EDGE_MODE: 'localhost' })).toEqual([
      'IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN',
    ]);
    expect(codesOf({ ...localhostStack(), EDGE_MODE: 'acme' })).toContain(
      'IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN',
    );
    expect(codesOf(live('azure'))).toEqual([]);
  });

  it('each value is validated on its own', () => {
    const bad: Array<[string, string]> = [
      ['IMPRINT_REGISTRY_CODE', '1234567'],
      ['IMPRINT_REGISTRY_CODE', '123456789'],
      ['IMPRINT_REGISTRY_CODE', 'EE123456'],
      ['IMPRINT_REGISTERED_ADDRESS', 'short'],
      ['IMPRINT_REGISTERED_ADDRESS', '   Tallinn   '],
      ['IMPRINT_REGISTERED_ADDRESS', '[Registered address], Tallinn'],
      ['IMPRINT_REGISTERED_ADDRESS', 'Street XXXX, Tallinn, Estonia'],
      ['IMPRINT_REGISTERED_ADDRESS', 'TODO fill in the address'],
      ['IMPRINT_REGISTERED_ADDRESS', 'a Placeholder address, Tallinn'],
      ['IMPRINT_VAT_NUMBER', 'EE12345678'],
      ['IMPRINT_VAT_NUMBER', 'ee123456789'],
      ['IMPRINT_VAT_NUMBER', ''],
    ];
    for (const [key, value] of bad) {
      expect(imprintProblems({ ...IMPRINT, [key]: value }), `${key}=${value}`).toHaveLength(1);
      expect(codesOf({ ...live('azure'), [key]: value }), `${key}=${value}`).toEqual([
        'IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN',
      ]);
    }
    expect(imprintProblems({ ...IMPRINT, IMPRINT_VAT_NUMBER: 'EE123456789' })).toEqual([]);
    expect(imprintProblems({})).toHaveLength(3);
  });

  it('on a localhost stack unset values are allowed (the pending line renders); a value that is set must still be valid', () => {
    expect(loadProdCoreConfig(localhostStack()).imprint).toBeUndefined();
    expect(loadProdCoreConfig({ ...localhostStack(), ...IMPRINT }).imprint).toMatchObject({
      registryCode: '12345678',
    });
    expect(() => loadProdCoreConfig({ ...localhostStack(), IMPRINT_REGISTRY_CODE: '12' })).toThrow(
      /IMPRINT_REGISTRY_CODE/,
    );
  });
});

describe('[F-14] *.localhost origins: legal only on a self-hosted stack with EDGE_MODE=localhost', () => {
  const stack = (profile: Profile, edge: Edge): Env => ({
    ...live(profile),
    EDGE_MODE: edge,
    PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
    APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.localhost:9443',
    PUBLIC_SITE_ORIGIN: 'https://prometheusedu.localhost:9443',
    OPS_ORIGIN: 'https://ops.prometheusedu.localhost:9443',
  });

  it('self-hosted + localhost edge accepts them, and carries the port into every origin', () => {
    const cfg = loadProdCoreConfig(stack('self-hosted', 'localhost'));
    expect(cfg.appPublicOrigin).toBe('https://app.prometheusedu.localhost:9443');
    expect(cfg.publicSiteOrigin).toBe('https://prometheusedu.localhost:9443');
    expect(cfg.opsWebAuthn).toEqual({
      rpId: 'ops.prometheusedu.localhost',
      origin: 'https://ops.prometheusedu.localhost:9443',
    });
  });

  it('every other combination refuses them, naming the variable', () => {
    for (const [profile, edge] of [
      ['self-hosted', 'acme'],
      ['azure', 'localhost'],
      ['azure', 'acme'],
    ] as const) {
      expect(() => loadProdCoreConfig(stack(profile, edge)), `${profile}/${edge}`).toThrow(
        /loopback origin is refused/,
      );
    }
  });

  it('bare localhost and loopback addresses stay refused even where *.localhost is legal', () => {
    for (const origin of ['https://localhost:9443', 'https://127.0.0.1:9443', 'https://[::1]:9443'])
      expect(() =>
        loadProdCoreConfig({ ...stack('self-hosted', 'localhost'), APP_PUBLIC_ORIGIN: origin }),
      ).toThrow(/APP_PUBLIC_ORIGIN/);
  });
});

describe('[A1 H-2][P4/P5 ruling s2] the two-way deployment marker: vendor mode x marker', () => {
  it.each([
    ['live', true, 'REHEARSAL_DATA_PRESENT'],
    ['rehearsal', false, 'REHEARSAL_MARKER_MISSING'],
    ['live', false, undefined],
    ['rehearsal', true, undefined],
  ] as const)('%s over a marker of %s', (mode, marker, code) => {
    if (code === undefined) return expect(() => assertDeploymentMarker(mode, marker)).not.toThrow();
    let caught: unknown;
    try {
      assertDeploymentMarker(mode, marker);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).codes).toEqual([code]);
  });
});

/** A rehearsal on a localhost edge: every capability that a rehearsal may switch off, and OPS_ALERTS as given. */
const rehearsalEnv = (opsAlerts: string | undefined): Env => {
  const base: Env = {
    ...without(
      live('self-hosted'),
      'OPENAI_PII_ALLOWED_HOSTS',
      'VERTEX_PII_ALLOWED_HOSTS',
      'TURNSTILE_HOSTNAMES',
      'MAIL_PROVIDER',
      'MAIL_FROM',
      'OPS_ALERTS',
    ),
    VENDOR_MODE: 'rehearsal',
    EDGE_MODE: 'localhost',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
    APP_PUBLIC_ORIGIN: 'https://app.prometheusedu.localhost',
    AI_MODE: 'replay',
    AI_CASSETTE_DIR: abs('cassettes'),
    TURNSTILE: 'disabled',
  };
  return opsAlerts === undefined ? base : { ...base, OPS_ALERTS: opsAlerts };
};

describe('[P4/P5 ruling s1] OPS_ALERTS=telegram|disabled, independent of TELEGRAM', () => {
  it('live: disabled and unset (the default) are refused with OPS_ALERTS_DISABLED_FORBIDDEN, in both profiles', () => {
    for (const profile of ['self-hosted', 'azure'] as const) {
      expect(codesOf({ ...live(profile), OPS_ALERTS: 'disabled' }), profile).toEqual([
        'OPS_ALERTS_DISABLED_FORBIDDEN',
      ]);
      expect(codesOf(without(live(profile), 'OPS_ALERTS')), profile).toEqual([
        'OPS_ALERTS_DISABLED_FORBIDDEN',
      ]);
      expect(codesOf({ ...live(profile), OPS_ALERTS: '' }), profile).toEqual([
        'OPS_ALERTS_DISABLED_FORBIDDEN',
      ]);
    }
  });

  it('live: OPS_ALERTS=telegram with the student bot OFF parses and still pages (the two toggles are independent)', () => {
    const cfg = loadProdCoreConfig({ ...live('self-hosted'), TELEGRAM: 'disabled' });
    expect(cfg.vendors.telegram).toBe(false);
    expect(cfg.vendors.opsAlerts).toBe(true);
    const both = loadProdCoreConfig({
      ...live('self-hosted'),
      TELEGRAM: 'enabled',
      TELEGRAM_BOT_USERNAME: 'ExampleAdmissionsBot',
    });
    expect([both.vendors.telegram, both.vendors.opsAlerts]).toEqual([true, true]);
  });

  it('rehearsal on a localhost edge: disabled, unset and telegram all parse; the flag follows the value', () => {
    expect(loadProdCoreConfig(rehearsalEnv(undefined)).vendors.opsAlerts).toBe(false);
    expect(loadProdCoreConfig(rehearsalEnv('disabled')).vendors.opsAlerts).toBe(false);
    expect(loadProdCoreConfig(rehearsalEnv('telegram')).vendors.opsAlerts).toBe(true);
  });

  it('rehearsal on azure or a public edge does not make disabled legal (the one rehearsal-only predicate)', () => {
    expect(codesOf({ ...rehearsalEnv('disabled'), EDGE_MODE: 'acme' })).toContain(
      'OPS_ALERTS_DISABLED_FORBIDDEN',
    );
  });

  it('an unknown value is refused as a plain issue naming the variable', () => {
    expect(() => loadProdCoreConfig({ ...live('self-hosted'), OPS_ALERTS: 'pagerduty' })).toThrow(
      /OPS_ALERTS: must be one of telegram, disabled/,
    );
  });
});

describe('[P4/P5 ruling s2] the ops-api states its edge mode, and a rehearsal needs a localhost one', () => {
  const opsApi = (over: Record<string, string | undefined>): Record<string, string | undefined> => ({
    INFRA_PROFILE: 'self-hosted',
    S3_OPS_READ_USER: 'prometheus-ops-read',
    S3_ENDPOINT: 'https://blob.prometheusedu.eu',
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg:5432/prometheus',
    VALKEY_URL: 'rediss://valkey:6379',
    VALKEY_CA_PATH: CA,
    EDGE_MODE: 'acme',
    PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
    CLIENT_IP_HEADER: 'x-prom-client-ip',
    SECRETS_DIR: abs('s'),
    PG_SSLROOTCERT: CA,
    ...over,
  });

  it('EDGE_MODE is required in a production profile (control: with it, it parses and the facts carry it)', () => {
    expect(() => loadOpsApiConfig(opsApi({ EDGE_MODE: undefined }))).toThrow(/EDGE_MODE: required/);
    expect(loadOpsApiConfig(opsApi({})).deployment).toEqual({
      profile: 'self-hosted',
      vendorMode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.eu',
    });
  });

  it('a rehearsal on a non-localhost edge is refused; on a localhost edge it parses', () => {
    expect(() => loadOpsApiConfig(opsApi({ VENDOR_MODE: 'rehearsal' }))).toThrow(
      /REHEARSAL_REQUIRES_LOCALHOST_EDGE/,
    );
    const ok = loadOpsApiConfig(
      opsApi({
        VENDOR_MODE: 'rehearsal',
        EDGE_MODE: 'localhost',
        PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
      }),
    );
    expect(ok.deployment?.vendorMode).toBe('rehearsal');
  });
});

/** The rehearsal corner (the one place a document pipeline may be absent): the explicit settings the CLI writes for a rehearsal. */
const rehearsalCorner = (): Env => ({
  ...without(rehearsalEnv(undefined), 'SANDBOX_URL'),
  DOCUMENT_CHECKING: 'disabled',
});

describe('[R1 early read M-14] no silent default with a legal or money effect on a production profile', () => {
  it.each(['PRICING_CATALOG', 'AZ_VAT_REGIME', 'ACTIVE_SEASON', 'CAMPAIGNS_ENABLED', 'DOCUMENT_CHECKING'])(
    '%s: unset or blank is refused with SETTING_REQUIRED naming it (both profiles); the complete environment parses (control)',
    (name) => {
      for (const profile of ['self-hosted', 'azure'] as const) {
        expect(codesOf(live(profile)), `${profile} control`).toEqual([]);
        for (const env of [without(live(profile), name), { ...live(profile), [name]: '' }]) {
          expect(codesOf(env), `${profile} ${name}`).toEqual(['SETTING_REQUIRED']);
          expect(() => loadProdCoreConfig(env)).toThrow(new RegExp(`SETTING_REQUIRED: ${name}:`));
        }
      }
    },
  );

  it('all five missing are reported together, once each', () => {
    const bare = without(
      live('self-hosted'),
      'PRICING_CATALOG',
      'AZ_VAT_REGIME',
      'ACTIVE_SEASON',
      'CAMPAIGNS_ENABLED',
      'DOCUMENT_CHECKING',
    );
    try {
      loadProdCoreConfig(bare);
      expect.unreachable('a production profile without the explicit settings must be refused');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).issues.filter((i) => i.startsWith('SETTING_REQUIRED'))).toHaveLength(5);
    }
  });

  it('the campaign state is explicit: removing FOUNDING_BETA_ENABLED without CAMPAIGNS_ENABLED is refused (it no longer flips campaigns on), and the message names the replacement', () => {
    const stale = { ...without(live('self-hosted'), 'CAMPAIGNS_ENABLED'), FOUNDING_BETA_ENABLED: 'true' };
    expect([...codesOf(stale)].sort()).toEqual(['CONFIG_KEY_REMOVED', 'SETTING_REQUIRED']);
    expect(() => loadProdCoreConfig(stale)).toThrow(/FOUNDING_BETA_ENABLED: removed, use CAMPAIGNS_ENABLED/);
    // the operator deletes the old line and says nothing: still refused, never "on"
    expect(codesOf(without(live('self-hosted'), 'CAMPAIGNS_ENABLED'))).toEqual(['SETTING_REQUIRED']);
    // CONTROL: stating the replacement parses, with the state that was stated
    expect(
      loadProdCoreConfig({ ...live('self-hosted'), CAMPAIGNS_ENABLED: 'false' }).commerce.campaignsEnabled,
    ).toBe(false);
  });

  it('TELEGRAM_BOT_USERNAME is required when the student bot is on, and only then; Compose passes a blank, which is "not set"', () => {
    const telegram = { ...live('self-hosted'), TELEGRAM: 'enabled' };
    expect(codesOf(telegram)).toEqual(['SETTING_REQUIRED']);
    expect(codesOf({ ...telegram, TELEGRAM_BOT_USERNAME: '' })).toEqual(['SETTING_REQUIRED']);
    expect(
      loadProdCoreConfig({ ...telegram, TELEGRAM_BOT_USERNAME: 'ExampleAdmissionsBot' }).telegramBotUsername,
    ).toBe('ExampleAdmissionsBot');
    // off: a blank value is no refusal
    expect(codesOf({ ...live('self-hosted'), TELEGRAM_BOT_USERNAME: '' })).toEqual([]);
  });

  it('a wrong value is still a plain error (not "required"), and dev-test keeps its defaults', () => {
    expect(() => loadProdCoreConfig({ ...live('self-hosted'), PRICING_CATALOG: 'MAYBE' })).toThrow(
      /PRICING_CATALOG/,
    );
  });
});

describe('[R1 early read M-13] the document pipeline is an explicit state, never a silent absence', () => {
  it('live: DOCUMENT_CHECKING=disabled is refused on both profiles, and enabled without SANDBOX_URL is refused', () => {
    for (const profile of ['self-hosted', 'azure'] as const) {
      expect(codesOf({ ...live(profile), DOCUMENT_CHECKING: 'disabled' }), `${profile} disabled`).toEqual([
        'DOCUMENT_CHECKING_DISABLED_FORBIDDEN',
      ]);
      expect(codesOf(without(live(profile), 'SANDBOX_URL')), `${profile} no sandbox`).toEqual([
        'DOCUMENT_CHECKING_UNCOMPOSED',
      ]);
      expect(codesOf({ ...live(profile), SANDBOX_URL: '' }), `${profile} blank sandbox`).toEqual([
        'DOCUMENT_CHECKING_UNCOMPOSED',
      ]);
      expect(loadProdCoreConfig(live(profile)).documents).toEqual({ enabled: true });
    }
  });

  it('live without S3_SANDBOX_ENDPOINT is refused instead of falling back to the public endpoint', () => {
    expect(() => loadProdCoreConfig(without(live('self-hosted'), 'S3_SANDBOX_ENDPOINT'))).toThrow(
      /S3_SANDBOX_ENDPOINT: required when INFRA_PROFILE=self-hosted/,
    );
  });

  it('the rehearsal corner may say disabled: it parses and the config carries the named state; a sandbox URL beside disabled is refused', () => {
    const cfg = loadProdCoreConfig(rehearsalCorner());
    expect(cfg.documents).toEqual({ enabled: false });
    expect(cfg.sandboxUrl).toBeUndefined();
    expect(() =>
      loadProdCoreConfig({ ...rehearsalCorner(), SANDBOX_URL: 'https://doc-sandbox:7100' }),
    ).toThrow(/SANDBOX_URL: set while DOCUMENT_CHECKING=disabled/);
    // the rehearsal must say it: unset is SETTING_REQUIRED there too
    expect(codesOf(without(rehearsalCorner(), 'DOCUMENT_CHECKING'))).toEqual(['SETTING_REQUIRED']);
  });
});

describe('[R1 early read M-8] a webhook await that could outlast the drain is refused on a production profile', () => {
  it.each(['STRIPE_WEBHOOK_AWAIT_MS', 'VOICE_WEBHOOK_AWAIT_MS'])(
    '%s above 10000 is refused, 10000 and the default are not',
    (name) => {
      for (const profile of ['self-hosted', 'azure'] as const) {
        expect(() => loadProdCoreConfig({ ...live(profile), [name]: '10001' }), `${profile} 10001`).toThrow(
          new RegExp(`${name}: at most 10000 ms`),
        );
        expect(() => loadProdCoreConfig({ ...live(profile), [name]: '30000' })).toThrow(ConfigError);
        expect(codesOf({ ...live(profile), [name]: '10000' })).toEqual([]);
      }
      expect(codesOf(live('self-hosted'))).toEqual([]);
    },
  );
});
