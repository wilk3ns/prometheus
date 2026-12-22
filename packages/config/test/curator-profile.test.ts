import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadProdCuratorConfig, type RefusalCode } from '../src/index.js';

/** [T8 P6-5][ADR-S-T8-01][C171] the production loader of the wiki-curator: every refusal with the passing environment as its control. */
const abs = (name: string): string => resolve(tmpdir(), name);
const CA = abs('stack-ca.pem');

type Env = Record<string, string | undefined>;

const live: Env = {
  INFRA_PROFILE: 'self-hosted',
  VENDOR_MODE: 'live',
  EDGE_MODE: 'acme',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
  PG_HOST: 'postgres',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  PG_SSLMODE: 'verify-full',
  PG_SSLROOTCERT: CA,
  SECRETS_DIR: abs('secrets'),
  S3_ENDPOINT: 'https://minio:9000',
  S3_ACCESS_KEY_ID: 'prometheus-curator',
  S3_CA_PATH: CA,
  VALKEY_URL: 'rediss://valkey:6379',
  VALKEY_CA_PATH: CA,
  AI_MODE: 'live',
  OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
  VERTEX_PII_ALLOWED_HOSTS: '*-aiplatform.googleapis.com',
};

const rehearsal: Env = {
  ...live,
  VENDOR_MODE: 'rehearsal',
  EDGE_MODE: 'localhost',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.localhost',
  AI_MODE: 'replay',
  AI_CASSETTE_DIR: abs('cassettes'),
};

const codesOf = (env: Env): readonly RefusalCode[] => {
  try {
    loadProdCuratorConfig(env);
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.codes;
  }
};

describe('loadProdCuratorConfig', () => {
  it('CONTROL: the live and the rehearsal environments load, with the model mode and the secrets directory', () => {
    const config = loadProdCuratorConfig(live);
    expect(config.profile).toBe('self-hosted');
    expect(config.ai.mode).toBe('live');
    expect(config.secrets).toEqual({ kind: 'dir', dir: abs('secrets') });
    expect(config.valkeyCaPath).toBe(CA);
    expect(loadProdCuratorConfig(rehearsal).ai.mode).toBe('replay');
  });

  it.each<[string, Env, RefusalCode]>([
    ['a plain-text Postgres', { PG_SSLMODE: 'disable', PG_SSLROOTCERT: undefined }, 'PG_TLS_REQUIRED'],
    ['a plain-text object store', { S3_ENDPOINT: 'http://minio:9000' }, 'S3_TLS_REQUIRED'],
    ['a plain-text Valkey', { VALKEY_URL: 'redis://valkey:6379' }, 'VALKEY_TLS_REQUIRED'],
    [
      'a password in the Valkey URL',
      { VALKEY_URL: 'rediss://:secret@valkey:6379' },
      'VALKEY_PASSWORD_IN_URL',
    ],
    ['no Valkey CA', { VALKEY_CA_PATH: undefined }, 'VALKEY_TLS_REQUIRED'],
    ['fixture hosts', { ALLOW_LOCAL_FIXTURE_HOSTS: 'true' }, 'FIXTURE_HOSTS_FORBIDDEN'],
    ['replayed models in live', { AI_MODE: 'replay', AI_CASSETTE_DIR: abs('c') }, 'AI_REPLAY_FORBIDDEN'],
    ['unpinned applicant-data hosts', { OPENAI_PII_ALLOWED_HOSTS: undefined }, 'PII_HOSTS_UNPINNED'],
  ])('refuses %s', (_what, change, code) => {
    expect(codesOf({ ...live, ...change })).toContain(code);
  });

  it('reports the violations of both halves together', () => {
    expect(codesOf({ ...live, VALKEY_URL: 'redis://valkey:6379', S3_ENDPOINT: 'http://minio:9000' })).toEqual(
      expect.arrayContaining(['VALKEY_TLS_REQUIRED', 'S3_TLS_REQUIRED']),
    );
  });

  it('runs the production profiles only', () => {
    expect(() => loadProdCuratorConfig({ ...live, INFRA_PROFILE: 'dev-test' })).toThrow(
      /production profiles only/,
    );
  });
});
