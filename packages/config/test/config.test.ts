import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCoreConfig } from '../src/dev-core.js';
import {
  ConfigError,
  LOCAL_PUBLIC_BASE_DOMAIN,
  loadAiConfig,
  assertBreakerFxConfigured,
  loadOpsAdminCliConfig,
  loadOpsApiConfig,
  normaliseOrigin,
  resolveOpsOrigin,
  resolvePublicBaseDomain,
  resolvePublicOrigins,
  loadOpsConfig,
  loadWikiCuratorConfig,
} from '../src/index.js';

const abs = resolve(tmpdir(), 'prometheus-secrets');

const local = {
  INFRA_PROFILE: 'local',
  PG_HOST: 'localhost',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  SECRETS_DIR: abs,
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY_ID: 'minio-dev',
};

describe('[T1-G1] config loader', () => {
  it('parses a minimal local profile with safe defaults', () => {
    const cfg = loadWikiCuratorConfig(local);
    expect(cfg.profile).toBe('dev-test'); // `local` parses as dev-test (ADR-S-T8-01)
    expect(cfg.postgres.port).toBe(5432);
    expect(cfg.crawler.allowLocalFixtureHosts).toBe(false);
    expect(cfg.snapshotBucket).toBe('wiki-snapshots');
    expect(cfg.liveCrawl).toBe(false);
  });

  it('parses ALLOW_LOCAL_FIXTURE_HOSTS strictly (no truthy coercion)', () => {
    expect(
      loadWikiCuratorConfig({ ...local, ALLOW_LOCAL_FIXTURE_HOSTS: 'true' }).crawler.allowLocalFixtureHosts,
    ).toBe(true);
    expect(
      loadWikiCuratorConfig({ ...local, ALLOW_LOCAL_FIXTURE_HOSTS: 'false' }).crawler.allowLocalFixtureHosts,
    ).toBe(false);
    expect(() => loadWikiCuratorConfig({ ...local, ALLOW_LOCAL_FIXTURE_HOSTS: '1' })).toThrow(ConfigError);
  });

  it('rejects local fixture hosts outside the local profile', () => {
    const azure = {
      INFRA_PROFILE: 'azure',
      PG_HOST: 'pg.internal',
      PG_PORT: '5432',
      PG_DATABASE: 'prometheus',
      PUBLIC_BASE_DOMAIN: 'prometheus.example',
      AZURE_BLOB_ACCOUNT_URL: 'https://promwiki.blob.core.windows.net',
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
      AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
    };
    expect(loadWikiCuratorConfig(azure).crawler.allowLocalFixtureHosts).toBe(false);
    expect(() => loadWikiCuratorConfig({ ...azure, ALLOW_LOCAL_FIXTURE_HOSTS: 'true' })).toThrow(
      /ALLOW_LOCAL_FIXTURE_HOSTS/,
    );
  });

  it('[review C1 L-5] PUBLIC_BASE_DOMAIN defaults only in the local profile: a deployed (azure) curator without it refuses to boot; CONTROL: with it set it boots', () => {
    const azure = {
      INFRA_PROFILE: 'azure',
      PG_HOST: 'pg.internal',
      PG_PORT: '5432',
      PG_DATABASE: 'prometheus',
      AZURE_BLOB_ACCOUNT_URL: 'https://promwiki.blob.core.windows.net',
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
      AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
    };
    expect(() => loadWikiCuratorConfig(azure)).toThrow(/PUBLIC_BASE_DOMAIN/);
    expect(
      loadWikiCuratorConfig({ ...azure, PUBLIC_BASE_DOMAIN: 'prometheus.example' }).publicBaseDomain,
    ).toBe('prometheus.example');
  });

  it('reports missing / invalid variables by name without echoing values', () => {
    try {
      loadWikiCuratorConfig({ ...local, SECRETS_DIR: 'relative/dir', PG_PORT: 'nope' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as ConfigError).message;
      expect(msg).toMatch(/SECRETS_DIR/);
      expect(msg).toMatch(/PG_PORT/);
      expect(msg).not.toMatch(/relative\/dir/);
    }
    expect(() => loadWikiCuratorConfig({})).toThrow(ConfigError);
  });

  it('[LOW-1] fixture exemption is host-scoped and empty unless explicitly enabled', () => {
    expect(loadWikiCuratorConfig(local).crawler.localFixtureHosts).toEqual([]);
    expect(
      loadWikiCuratorConfig({ ...local, ALLOW_LOCAL_FIXTURE_HOSTS: 'true' }).crawler.localFixtureHosts,
    ).toEqual(['localhost']);
    expect(
      loadWikiCuratorConfig({
        ...local,
        ALLOW_LOCAL_FIXTURE_HOSTS: 'true',
        LOCAL_FIXTURE_HOSTS: 'Fixture.Local, localhost',
      }).crawler.localFixtureHosts,
    ).toEqual(['fixture.local', 'localhost']);
    expect(() =>
      loadWikiCuratorConfig({ ...local, ALLOW_LOCAL_FIXTURE_HOSTS: 'true', LOCAL_FIXTURE_HOSTS: 'http://x' }),
    ).toThrow(/LOCAL_FIXTURE_HOSTS/);
  });
});

describe('[T3-G8] loadAiConfig: APPLICANT_PII approval is bound to allowlisted endpoint hosts', () => {
  const live = { AI_MODE: 'live' };
  const cfg = (env: Record<string, string>) => {
    const c = loadAiConfig({ ...live, ...env });
    if (c.mode !== 'live') throw new Error('expected live');
    return c;
  };

  it('OpenAI: Azure OpenAI hosts are approved by default; api.openai.com only when explicitly listed', () => {
    expect(cfg({ OPENAI_BASE_URL: 'https://acme.openai.azure.com/openai/v1' }).openai.piiApproved).toBe(true);
    expect(cfg({ OPENAI_BASE_URL: 'https://acme.cognitiveservices.azure.com/v1' }).openai.piiApproved).toBe(
      true,
    );
    expect(cfg({}).openai.piiApproved).toBe(false); // default host api.openai.com is not in the default list
    expect(cfg({ OPENAI_PII_ALLOWED_HOSTS: 'api.openai.com' }).openai.piiApproved).toBe(true);
    expect(cfg({ OPENAI_BASE_URL: 'https://other.example.com/v1' }).openai.piiApproved).toBe(false);
  });

  it('an explicitly empty allowlist denies everything; wildcards never span a dot', () => {
    expect(
      cfg({ OPENAI_BASE_URL: 'https://acme.openai.azure.com/v1', OPENAI_PII_ALLOWED_HOSTS: '' }).openai
        .piiApproved,
    ).toBe(false);
    expect(cfg({ OPENAI_BASE_URL: 'https://a.b.openai.azure.com/v1' }).openai.piiApproved).toBe(false);
  });

  it('Vertex: approved when its regional host matches VERTEX_PII_ALLOWED_HOSTS (default incl. global)', () => {
    const vertex = (location: string, extra: Record<string, string> = {}) =>
      cfg({ GEMINI_MODE: 'vertex', VERTEX_PROJECT: 'p', VERTEX_LOCATION: location, ...extra }).gemini;
    expect(vertex('europe-west3').piiApproved).toBe(true);
    expect(vertex('global').piiApproved).toBe(true);
    expect(
      vertex('europe-west3', { VERTEX_PII_ALLOWED_HOSTS: 'europe-west4-aiplatform.googleapis.com' })
        .piiApproved,
    ).toBe(false);
  });

  it('the consumer Gemini API is hard-refused for APPLICANT_PII and can never be allowlisted', () => {
    expect(cfg({}).gemini).toEqual({ mode: 'direct', piiApproved: false });
    expect(() =>
      loadAiConfig({ ...live, VERTEX_PII_ALLOWED_HOSTS: 'generativelanguage.googleapis.com' }),
    ).toThrow(ConfigError);
    expect(() => loadAiConfig({ ...live, VERTEX_PII_ALLOWED_HOSTS: '*.googleapis.com' })).toThrow(
      ConfigError,
    );
  });

  it('replay mode needs no keys and no endpoint', () => {
    expect(loadAiConfig({ AI_CASSETTE_DIR: process.cwd() })).toEqual({
      mode: 'replay',
      cassetteDir: process.cwd(),
    });
  });
});

describe('[T2-G9][LOW-6] PG_SSLMODE', () => {
  it('defaults to disable only for the local profile and honours an explicit mode', () => {
    expect(loadWikiCuratorConfig(local).postgres.sslmode).toBe('disable');
    expect(loadWikiCuratorConfig({ ...local, PG_SSLMODE: 'verify-full' }).postgres.sslmode).toBe(
      'verify-full',
    );
  });
});

describe('[docs/06][R-2] Postgres TLS: PG_SSLMODE=disable is local-only', () => {
  const azure = {
    INFRA_PROFILE: 'azure',
    PG_HOST: 'pg.internal',
    PG_PORT: '5432',
    PG_DATABASE: 'prometheus',
    PUBLIC_BASE_DOMAIN: 'prometheus.example',
    AZURE_BLOB_ACCOUNT_URL: 'https://promwiki.blob.core.windows.net',
    AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
    AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
  };
  const ops = { OPS_DATABASE_URL: 'postgres://ops_x:pw@pg.internal:5432/prometheus', SECRETS_DIR: abs };

  it('the curator refuses an explicit disable outside local and defaults to verify-full', () => {
    expect(loadWikiCuratorConfig(azure).postgres.sslmode).toBe('verify-full');
    expect(() => loadWikiCuratorConfig({ ...azure, PG_SSLMODE: 'disable' })).toThrow(/PG_SSLMODE/);
    // ADR-S-T8-01: a production profile accepts verify-full only (`require` encrypts without knowing who answered)
    expect(() => loadWikiCuratorConfig({ ...azure, PG_SSLMODE: 'require' })).toThrow(/PG_TLS_REQUIRED/);
  });
  it('the ops CLI needs an explicit profile; local defaults to disable, azure to verify-full and refuses disable', () => {
    expect(() => loadOpsConfig(ops)).toThrow(/INFRA_PROFILE/);
    expect(loadOpsConfig({ ...ops, INFRA_PROFILE: 'local' }).postgres.sslmode).toBe('disable');
    expect(loadOpsConfig({ ...ops, INFRA_PROFILE: 'azure' }).postgres.sslmode).toBe('verify-full');
    expect(() => loadOpsConfig({ ...ops, INFRA_PROFILE: 'azure', PG_SSLMODE: 'require' })).toThrow(
      /PG_TLS_REQUIRED/,
    );
    expect(loadOpsConfig({ ...ops, INFRA_PROFILE: 'dev-test' }).postgres.sslmode).toBe('disable');
    expect(() => loadOpsConfig({ ...ops, INFRA_PROFILE: 'azure', PG_SSLMODE: 'disable' })).toThrow(
      /PG_SSLMODE: 'disable' is refused/,
    );
  });
});

/** [T6-M-C2a][reviewer M-C1 C1 M-3] the client address comes from a header the trusted edge writes; without it on azure the boot fails closed. */
describe('[M-3] CLIENT_IP_HEADER is required on the azure deploy target', () => {
  const opsApi = {
    INFRA_PROFILE: 'azure',
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg.internal:5432/prometheus',
    VALKEY_URL: 'rediss://valkey.internal:6380',
    EDGE_MODE: 'acme',
    PUBLIC_BASE_DOMAIN: 'prometheus.example',
    AZURE_BLOB_ACCOUNT_URL: 'https://promvault.blob.core.windows.net',
    SECRETS_DIR: abs,
    AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
    AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
  };
  it('the ops-api refuses an azure boot without it and accepts it with it', () => {
    expect(() => loadOpsApiConfig(opsApi)).toThrow(/CLIENT_IP_HEADER/);
    expect(loadOpsApiConfig({ ...opsApi, CLIENT_IP_HEADER: 'x-prom-client-ip' }).clientIpHeader).toBe(
      'x-prom-client-ip',
    );
  });
  it('the local profile needs no header (control)', () => {
    expect(
      loadOpsApiConfig({ ...opsApi, INFRA_PROFILE: 'local', VALKEY_URL: 'redis://localhost:6379' })
        .clientIpHeader,
    ).toBeUndefined();
  });
});

/** [ENG-T8 P8b][ADR-S-T8-06] the ops-api's read-only vault reader is composed only when its user is named, and then signs for a public https host. */
describe('[ENG-T8 P8b] the ops-api vault reader settings', () => {
  const opsApi = {
    INFRA_PROFILE: 'self-hosted',
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg.internal:5432/prometheus',
    VALKEY_URL: 'rediss://valkey.internal:6380',
    EDGE_MODE: 'acme',
    PUBLIC_BASE_DOMAIN: 'prometheus.example',
    SECRETS_DIR: abs,
    VALKEY_CA_PATH: abs,
    PG_SSLROOTCERT: abs,
    CLIENT_IP_HEADER: 'x-prom-client-ip',
  };
  const reader = { S3_OPS_READ_USER: 'prometheus-ops-read', S3_ENDPOINT: 'https://blob.prometheus.example' };

  it('no user, no reader (even with an endpoint set: dev-test shares it with the core)', () => {
    const dev = {
      ...opsApi,
      INFRA_PROFILE: 'dev-test',
      PUBLIC_BASE_DOMAIN: undefined,
      PG_SSLROOTCERT: undefined,
    };
    expect(loadOpsApiConfig(dev).vaultReader).toBeUndefined();
    expect(loadOpsApiConfig({ ...dev, S3_ENDPOINT: reader.S3_ENDPOINT }).vaultReader).toBeUndefined();
  });
  it('a user and a public endpoint compose it, with the clean bucket and region defaults', () => {
    expect(loadOpsApiConfig({ ...opsApi, ...reader }).vaultReader).toEqual({
      kind: 's3',
      endpoint: 'https://blob.prometheus.example',
      region: 'eu-central-1',
      accessKeyId: 'prometheus-ops-read',
      cleanVaultBucket: 'clean-vault',
    });
  });
  it('refuses a user without an endpoint, and an http endpoint on a production profile', () => {
    expect(() => loadOpsApiConfig({ ...opsApi, S3_OPS_READ_USER: 'u' })).toThrow(/S3_ENDPOINT/);
    expect(() => loadOpsApiConfig({ ...opsApi, ...reader, S3_ENDPOINT: 'http://minio:9000' })).toThrow(
      /S3_TLS_REQUIRED/,
    );
  });
});

/**
 * [T6-M-C3][carry PUBLIC_BASE_DOMAIN, reviewer MC2B C1 L-5][guardrails: ops WebAuthn rpId and pay links come from the domain; a defaulted domain on a deployed process guards the wrong name]
 * the domain has a default for INFRA_PROFILE=local only; core, ops-api, ops CLI and wiki-curator refuse to boot without it anywhere else.
 */
describe('[T6-M-C3] PUBLIC_BASE_DOMAIN defaults only in the local profile', () => {
  const opsApi = {
    AZURE_BLOB_ACCOUNT_URL: 'https://promvault.blob.core.windows.net',
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg.internal:5432/prometheus',
    VALKEY_URL: 'rediss://valkey.internal:6380',
    EDGE_MODE: 'acme',
    CLIENT_IP_HEADER: 'x-prom-client-ip',
    SECRETS_DIR: abs,
    AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
    AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
  };
  const coreLocal = {
    INFRA_PROFILE: 'local',
    PG_HOST: 'localhost',
    PG_PORT: '5432',
    PG_DATABASE: 'p',
    SECRETS_DIR: abs,
    AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
    AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
    VALKEY_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_ACCESS_KEY_ID: 'minio-dev',
    MOCK_OIDC_URL: 'http://localhost:9999',
    GOOGLE_OIDC_CLIENT_IDS: 'g',
    APPLE_OIDC_CLIENT_IDS: 'a',
  };

  it('the rule itself: local defaults, anything else without a value is refused naming the variable, a value always wins', () => {
    expect(resolvePublicBaseDomain('local', undefined)).toEqual({
      ok: true,
      domain: LOCAL_PUBLIC_BASE_DOMAIN,
    });
    expect(resolvePublicBaseDomain('local', '')).toEqual({ ok: true, domain: LOCAL_PUBLIC_BASE_DOMAIN });
    expect(resolvePublicBaseDomain('azure', undefined)).toMatchObject({ ok: false });
    expect(resolvePublicBaseDomain('azure', '')).toMatchObject({ ok: false });
    expect(resolvePublicBaseDomain('azure', 'prometheus.example')).toEqual({
      ok: true,
      domain: 'prometheus.example',
    });
  });

  it('ops-api: azure without the domain refuses to boot (CONTROL: with it, rpId and origin follow it; local without it takes the dev default)', () => {
    expect(() => loadOpsApiConfig({ ...opsApi, INFRA_PROFILE: 'azure' })).toThrow(/PUBLIC_BASE_DOMAIN/);
    const deployed = loadOpsApiConfig({
      ...opsApi,
      INFRA_PROFILE: 'azure',
      PUBLIC_BASE_DOMAIN: 'prometheus.example',
    });
    expect([deployed.rpId, deployed.origin]).toEqual([
      'ops.prometheus.example',
      'https://ops.prometheus.example',
    ]);
    const local = loadOpsApiConfig({
      ...opsApi,
      INFRA_PROFILE: 'local',
      VALKEY_URL: 'redis://localhost:6379',
    });
    expect(local.publicBaseDomain).toBe(LOCAL_PUBLIC_BASE_DOMAIN);
  });

  it('ops CLI: the same rule (it signs for the same relying party)', () => {
    const cli = { OPS_ADMIN_DATABASE_URL: 'postgres://migrator_local:pw@pg.internal:5432/prometheus' };
    expect(() => loadOpsAdminCliConfig({ ...cli, INFRA_PROFILE: 'azure' })).toThrow(/PUBLIC_BASE_DOMAIN/);
    expect(loadOpsAdminCliConfig({ ...cli, INFRA_PROFILE: 'local' }).rpId).toBe(
      `ops.${LOCAL_PUBLIC_BASE_DOMAIN}`,
    );
  });

  it('core: loadCoreConfig composes dev-test only (a production profile is refused outright and has loadProdCoreConfig); dev-test without the domain takes the dev default and derives the pay origin from it', () => {
    expect(() => loadCoreConfig({ ...coreLocal, INFRA_PROFILE: 'azure' })).toThrow(/loadProdCoreConfig/);
    expect(() => loadCoreConfig({ ...coreLocal, INFRA_PROFILE: 'self-hosted' })).toThrow(
      /loadProdCoreConfig/,
    );
    expect(loadCoreConfig({ ...coreLocal, INFRA_PROFILE: 'dev-test' }).profile).toBe('dev-test');
    const cfg = loadCoreConfig(coreLocal);
    expect(cfg.publicBaseDomain).toBe(LOCAL_PUBLIC_BASE_DOMAIN);
    expect(cfg.commerce.payPublicOrigin).toBe(`https://pay.${LOCAL_PUBLIC_BASE_DOMAIN}`);
    expect(loadCoreConfig({ ...coreLocal, PUBLIC_BASE_DOMAIN: 'prometheus.example' }).publicBaseDomain).toBe(
      'prometheus.example',
    );
  });

  it('[ADR-S-T7-23b][ADR-S-T8-01] the campaign switch is CAMPAIGNS_ENABLED alone: unset means on, false means off, and the removed FOUNDING_BETA_ENABLED is a boot refusal with whatever value', () => {
    const on = (env: Record<string, string>): boolean =>
      loadCoreConfig({ ...coreLocal, ...env }).commerce.campaignsEnabled;
    expect(on({})).toBe(true);
    expect(on({ CAMPAIGNS_ENABLED: 'false' })).toBe(false);
    expect(on({ CAMPAIGNS_ENABLED: 'true' })).toBe(true);
    for (const bad of ['maybe', '']) {
      expect(
        () => loadCoreConfig({ ...coreLocal, CAMPAIGNS_ENABLED: bad }),
        `CAMPAIGNS_ENABLED=${bad}`,
      ).toThrow(ConfigError);
    }
    // CONTROL (campaigns must not flip on or off by accident): a stale name never changes the state, it stops the boot
    for (const value of ['true', 'false', '', 'maybe'])
      for (const campaigns of [undefined, 'true', 'false']) {
        const env = {
          ...coreLocal,
          FOUNDING_BETA_ENABLED: value,
          ...(campaigns === undefined ? {} : { CAMPAIGNS_ENABLED: campaigns }),
        };
        expect(
          () => loadCoreConfig(env),
          `FOUNDING_BETA_ENABLED=${value} CAMPAIGNS_ENABLED=${campaigns}`,
        ).toThrow(/CONFIG_KEY_REMOVED/);
      }
  });

  it('wiki-curator: azure without the domain refuses to boot (the rule it already had, now stated with the others)', () => {
    expect(() =>
      loadWikiCuratorConfig({
        INFRA_PROFILE: 'azure',
        PG_HOST: 'pg.internal',
        PG_PORT: '5432',
        PG_DATABASE: 'prometheus',
        AZURE_BLOB_ACCOUNT_URL: 'https://promwiki.blob.core.windows.net',
        AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
        AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
      }),
    ).toThrow(/PUBLIC_BASE_DOMAIN/);
  });
});

/**
 * [T6-M-C3][reviewer M-2][WF-15 CB-05 UA >= 750k / 900k UAH] a deployed process with no UAH per EUR rate refuses to boot (a legal-threshold breaker whose UA half can never fire must not
 * run silently); the local profile may run without it (the board then shows the UA line NOT_CONFIGURED: t6-mc3-breakers.test.ts).
 */
describe('[T6-M-C3][M-2] BREAKER_UAH_PER_EUR is required outside the local profile', () => {
  it('azure without the rate is refused naming the variable; with it, and local without it, boot', () => {
    expect(() => assertBreakerFxConfigured('azure', undefined)).toThrow(/BREAKER_UAH_PER_EUR/);
    expect(() => assertBreakerFxConfigured('azure', 41.5)).not.toThrow();
    expect(() => assertBreakerFxConfigured('local', undefined)).not.toThrow();
  });
});

/**
 * [T7-M-0.2b][mail links] the student app and the public site are two origins; a deployed process refuses a localhost one and an unset app origin, the local profile defaults both.
 */
describe('[T7-M-0.2b] public origins', () => {
  const none = { appPublicOrigin: undefined, publicSiteOrigin: undefined };
  it('local defaults the app to the dev server and the site to https://<domain>; an explicit value wins and loses its trailing slash', () => {
    const r = resolvePublicOrigins('local', none, 'prometheusedu.eu');
    expect(r).toEqual({
      ok: true,
      origins: { appPublicOrigin: 'http://localhost:5173', publicSiteOrigin: 'https://prometheusedu.eu' },
    });
    const set = resolvePublicOrigins(
      'local',
      {
        appPublicOrigin: 'http://app.prometheusedu.localhost:7080/',
        publicSiteOrigin: 'http://prometheusedu.localhost:7080/',
      },
      'prometheusedu.eu',
    );
    expect(set.ok && set.origins.publicSiteOrigin).toBe('http://prometheusedu.localhost:7080');
  });
  it('a deployed process (azure) needs an explicit app origin and refuses a loopback one on either variable', () => {
    const missing = resolvePublicOrigins('azure', none, 'prometheusedu.eu');
    expect(!missing.ok && missing.issues.join(' ')).toMatch(/APP_PUBLIC_ORIGIN: required/);
    for (const host of [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://app.prometheusedu.localhost:7080',
    ]) {
      const r = resolvePublicOrigins(
        'azure',
        { appPublicOrigin: host, publicSiteOrigin: undefined },
        'prometheusedu.eu',
      );
      expect(!r.ok && r.issues.join(' '), host).toMatch(/APP_PUBLIC_ORIGIN: a loopback origin is refused/);
      const s = resolvePublicOrigins(
        'azure',
        { appPublicOrigin: 'https://app.prometheusedu.eu', publicSiteOrigin: host },
        'prometheusedu.eu',
      );
      expect(!s.ok && s.issues.join(' '), host).toMatch(/PUBLIC_SITE_ORIGIN: a loopback origin is refused/);
    }
    const ok = resolvePublicOrigins(
      'azure',
      { appPublicOrigin: 'https://app.prometheusedu.eu', publicSiteOrigin: undefined },
      'prometheusedu.eu',
    );
    expect(ok.ok && ok.origins.publicSiteOrigin).toBe('https://prometheusedu.eu');
  });
  it('loadCoreConfig carries both origins', () => {
    const cfg = loadCoreConfig({
      INFRA_PROFILE: 'local',
      PG_HOST: 'localhost',
      PG_PORT: '5432',
      PG_DATABASE: 'p',
      SECRETS_DIR: abs,
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
      AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
      VALKEY_URL: 'redis://localhost:6379',
      S3_ENDPOINT: 'http://localhost:9000',
      S3_ACCESS_KEY_ID: 'minio-dev',
      MOCK_OIDC_URL: 'http://localhost:9999',
      GOOGLE_OIDC_CLIENT_IDS: 'g',
      APPLE_OIDC_CLIENT_IDS: 'a',
      PUBLIC_SITE_ORIGIN: 'http://prometheusedu.localhost:7080',
    });
    expect(cfg.publicSiteOrigin).toBe('http://prometheusedu.localhost:7080');
    expect(cfg.appPublicOrigin).toBe('http://localhost:5173');
  });
});

/**
 * [T7 R1 MEDIUM][ADR-S-T7-07/08 exact byte-equal Origin checks] every origin the process compares byte for byte is canonicalised with `new URL(v).origin`: a value that would never equal the browser's `Origin`
 * header (upper-case host, default port) is normalised instead of locking every browser out, a path / query / fragment / credentials are refused, and a deployed process takes https only.
 */
describe('[T7-R1] origin canonicalisation', () => {
  it('upper-case host, default port and a trailing slash all become the origin a browser sends', () => {
    for (const [raw, want] of [
      ['https://APP.Prometheusedu.EU', 'https://app.prometheusedu.eu'],
      ['https://app.prometheusedu.eu:443', 'https://app.prometheusedu.eu'],
      ['https://app.prometheusedu.eu/', 'https://app.prometheusedu.eu'],
      ['https://app.prometheusedu.eu:8443', 'https://app.prometheusedu.eu:8443'],
    ] as const) {
      expect(normaliseOrigin('X', raw, 'azure'), raw).toEqual({ ok: true, origin: want });
    }
  });

  it('a path, a query, a fragment, credentials and a non-http scheme are refused (CONTROL: the bare origin passes)', () => {
    for (const raw of [
      'https://app.prometheusedu.eu/app',
      'https://app.prometheusedu.eu/?a=1',
      'https://app.prometheusedu.eu/#x',
      'https://user:pw@app.prometheusedu.eu',
      'ftp://app.prometheusedu.eu',
      'not a url',
    ])
      expect(normaliseOrigin('X', raw, 'azure').ok, raw).toBe(false);
    expect(normaliseOrigin('X', 'https://app.prometheusedu.eu', 'azure').ok).toBe(true);
  });

  it('http is local-only: refused outside the local profile, accepted locally (CONTROL)', () => {
    expect(normaliseOrigin('X', 'http://app.prometheusedu.eu', 'azure')).toMatchObject({ ok: false });
    expect(normaliseOrigin('X', 'http://localhost:5173', 'local')).toEqual({
      ok: true,
      origin: 'http://localhost:5173',
    });
  });

  it('APP_PUBLIC_ORIGIN and PUBLIC_SITE_ORIGIN: canonical when set, a path or http refused on a deployed profile, each naming its variable', () => {
    const ok = resolvePublicOrigins(
      'azure',
      { appPublicOrigin: 'https://APP.prometheusedu.eu:443/', publicSiteOrigin: 'https://Prometheusedu.eu' },
      'prometheusedu.eu',
    );
    expect(ok).toEqual({
      ok: true,
      origins: {
        appPublicOrigin: 'https://app.prometheusedu.eu',
        publicSiteOrigin: 'https://prometheusedu.eu',
      },
    });
    const bad = resolvePublicOrigins(
      'azure',
      {
        appPublicOrigin: 'http://app.prometheusedu.eu',
        publicSiteOrigin: 'https://prometheusedu.eu/landing',
      },
      'prometheusedu.eu',
    );
    expect(!bad.ok && bad.issues.join(' ')).toMatch(/APP_PUBLIC_ORIGIN: https is required/);
    expect(!bad.ok && bad.issues.join(' ')).toMatch(/PUBLIC_SITE_ORIGIN: an origin has no path/);
  });

  it('OPS_ORIGIN: the override is canonicalised in the core, the ops-api and the ops CLI; a path or http is a boot refusal on azure', () => {
    expect(resolveOpsOrigin('azure', 'https://OPS.prometheusedu.eu:443', 'prometheusedu.eu')).toEqual({
      ok: true,
      origin: 'https://ops.prometheusedu.eu',
    });
    expect(resolveOpsOrigin('azure', undefined, 'prometheusedu.eu')).toEqual({
      ok: true,
      origin: 'https://ops.prometheusedu.eu',
    });
    const opsApi = {
      INFRA_PROFILE: 'azure',
      AZURE_BLOB_ACCOUNT_URL: 'https://promvault.blob.core.windows.net',
      OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server@pg.internal:5432/prometheus',
      VALKEY_URL: 'rediss://valkey.internal:6380',
      EDGE_MODE: 'acme',
      CLIENT_IP_HEADER: 'x-prom-client-ip',
      SECRETS_DIR: abs,
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
      AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
      PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
    };
    expect(loadOpsApiConfig({ ...opsApi, OPS_ORIGIN: 'https://OPS.prometheusedu.eu:443' }).origin).toBe(
      'https://ops.prometheusedu.eu',
    );
    expect(() => loadOpsApiConfig({ ...opsApi, OPS_ORIGIN: 'https://ops.prometheusedu.eu/console' })).toThrow(
      /OPS_ORIGIN: an origin has no path/,
    );
    expect(() => loadOpsApiConfig({ ...opsApi, OPS_ORIGIN: 'http://ops.prometheusedu.eu' })).toThrow(
      /OPS_ORIGIN: https is required/,
    );
  });

  it('[R1 C2 NIT] OPS_ORIGIN: a loopback host is a boot refusal outside local (https://localhost, 127.x, [::1], *.localhost); the local profile and a public host are the controls', () => {
    for (const host of ['https://localhost', 'https://127.0.0.1', 'https://[::1]', 'https://ops.localhost']) {
      expect(resolveOpsOrigin('azure', host, 'prometheusedu.eu')).toEqual({
        ok: false,
        issue: 'OPS_ORIGIN: a loopback origin is refused when INFRA_PROFILE=azure',
      });
    }
    expect(resolveOpsOrigin('local', 'http://localhost:5174', 'prometheusedu.eu')).toEqual({
      ok: true,
      origin: 'http://localhost:5174',
    });
    expect(resolveOpsOrigin('azure', 'https://ops.prometheusedu.eu', 'prometheusedu.eu')).toMatchObject({
      ok: true,
    });
  });
});
