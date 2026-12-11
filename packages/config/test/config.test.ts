import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadAiConfig,
  loadOpsApiConfig,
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
    expect(cfg.profile).toBe('local');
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
      AZURE_BLOB_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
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
      AZURE_BLOB_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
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
    AZURE_BLOB_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
    AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
  };
  const ops = { OPS_DATABASE_URL: 'postgres://ops_x:pw@pg.internal:5432/prometheus', SECRETS_DIR: abs };

  it('the curator refuses an explicit disable outside local and defaults to verify-full', () => {
    expect(loadWikiCuratorConfig(azure).postgres.sslmode).toBe('verify-full');
    expect(() => loadWikiCuratorConfig({ ...azure, PG_SSLMODE: 'disable' })).toThrow(/PG_SSLMODE/);
    expect(loadWikiCuratorConfig({ ...azure, PG_SSLMODE: 'require' }).postgres.sslmode).toBe('require');
  });
  it('the ops CLI needs an explicit profile; local defaults to disable, azure to verify-full and refuses disable', () => {
    expect(() => loadOpsConfig(ops)).toThrow(/INFRA_PROFILE/);
    expect(loadOpsConfig({ ...ops, INFRA_PROFILE: 'local' }).postgres.sslmode).toBe('disable');
    expect(loadOpsConfig({ ...ops, INFRA_PROFILE: 'azure' }).postgres.sslmode).toBe('verify-full');
    expect(loadOpsConfig({ ...ops, INFRA_PROFILE: 'azure', PG_SSLMODE: 'require' }).postgres.sslmode).toBe(
      'require',
    );
    expect(() => loadOpsConfig({ ...ops, INFRA_PROFILE: 'azure', PG_SSLMODE: 'disable' })).toThrow(
      /PG_SSLMODE: 'disable' is refused/,
    );
  });
});

/** [T6-M-C2a][reviewer M-C1 C1 M-3] the client address comes from a header the trusted edge writes; without it on azure the boot fails closed. */
describe('[M-3] CLIENT_IP_HEADER is required on the azure deploy target', () => {
  const opsApi = {
    INFRA_PROFILE: 'azure',
    OPS_API_SERVER_DATABASE_URL: 'postgres://ops_api_server:pw@pg.internal:5432/prometheus',
    VALKEY_URL: 'rediss://valkey.internal:6380',
    SECRETS_DIR: abs,
  };
  it('the ops-api refuses an azure boot without it and accepts it with it', () => {
    expect(() => loadOpsApiConfig(opsApi)).toThrow(/CLIENT_IP_HEADER/);
    expect(loadOpsApiConfig({ ...opsApi, CLIENT_IP_HEADER: 'x-azure-clientip' }).clientIpHeader).toBe(
      'x-azure-clientip',
    );
  });
  it('the local profile needs no header (control)', () => {
    expect(
      loadOpsApiConfig({ ...opsApi, INFRA_PROFILE: 'local', VALKEY_URL: 'redis://localhost:6379' })
        .clientIpHeader,
    ).toBeUndefined();
  });
});
