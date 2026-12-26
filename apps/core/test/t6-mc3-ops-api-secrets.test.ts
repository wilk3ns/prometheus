import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { StripeReadPayments } from '@prometheus/infra-adapters/stripe';
import {
  S3_OPS_READ_KEY,
  STRIPE_OPS_READ_KEY,
  openStripeReadPort,
  openVaultReader,
} from '../src/composition/ops-api.js';

/**
 * [T6-M-C3][H-2][ADR-020 threat model: the ops-api process is the assumed-compromised component; docs/06 least privilege on payment secrets] the ops-api holds neither the Stripe secret
 * key nor the webhook signing secret: its only vendor credential is a restricted read key, and a missing key closes the settlement routes instead of widening the credential.
 */
/** The source with its comments removed: what the code READS, not what its documentation says it does not. */
const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/^\s*\/\/.*$/gmu, '');

const secretsOf = (values: Record<string, string>, asked: string[] = []): SecretsPort => ({
  getSecret: (name) => {
    asked.push(name);
    const v = values[name];
    return v === undefined ? Promise.reject(new SecretNotFoundError(name)) : Promise.resolve(v);
  },
});

describe('[T6-M-C3][H-2] the ops-api composition never reads the two full Stripe secrets', () => {
  it('fitness: neither composition/ops-api.ts nor the entry names stripe_secret_key, stripe_webhook_secret or the full-key adapter', () => {
    for (const file of ['../src/composition/ops-api.ts', '../src/ops-server.ts']) {
      const source = read(file);
      for (const forbidden of ['stripe_secret_key', 'stripe_webhook_secret', 'StripePayments'])
        expect(source.includes(forbidden), `${file} must not mention ${forbidden}`).toBe(false);
    }
    expect(read('../src/composition/ops-api.ts')).toContain(STRIPE_OPS_READ_KEY);
  });

  it('openStripeReadPort asks for exactly one secret, stripe_ops_read_key, and never for the two full ones', async () => {
    const asked: string[] = [];
    const port = await openStripeReadPort(
      secretsOf({ stripe_ops_read_key: 'rk_test_local_abcdef0123456789' }, asked),
      'dev-test',
    );
    expect(port).toBeDefined();
    expect(asked).toEqual(['stripe_ops_read_key']);
    expect(Object.keys(port ?? {}).sort()).toEqual(['listDisputes', 'listRefunds']);
  });

  it('no key yet (T8 creates it): no port, so the settlement routes are a 503 and nothing falls back to a full key', async () => {
    const asked: string[] = [];
    const port = await openStripeReadPort(
      secretsOf({ stripe_secret_key: 'sk_live_abcdefghijkl', stripe_webhook_secret: 'whsec_x' }, asked),
      'azure',
    );
    expect(port).toBeUndefined();
    expect(asked).toEqual(['stripe_ops_read_key']);
  });

  it('FAILING CONTROLS: a full secret key, a malformed value and a local placeholder outside the local profile all fail the boot', async () => {
    await expect(
      openStripeReadPort(secretsOf({ stripe_ops_read_key: 'sk_live_abcdefghijkl' }), 'azure'),
    ).rejects.toThrow(/restricted key/u);
    await expect(openStripeReadPort(secretsOf({ stripe_ops_read_key: 'rk_x' }), 'dev-test')).rejects.toThrow(
      /restricted key/u,
    );
    await expect(
      openStripeReadPort(secretsOf({ stripe_ops_read_key: 'rk_test_local_abcdef0123456789' }), 'azure'),
    ).rejects.toThrow(/placeholder/u);
    expect(() => new StripeReadPayments({ restrictedKey: 'sk_live_abcdefghijkl' })).toThrow(RangeError);
  });
});

/** [ENG-T8 P8b][ADR-S-T8-06] the one object-store credential of the ops-api is the key of the read-only user. */
describe('[ENG-T8 P8b] openVaultReader asks for the ops-read key and never for the application or curator key', () => {
  const config = {
    kind: 's3',
    endpoint: 'https://blob.prometheus.example',
    region: 'eu-central-1',
    accessKeyId: 'prometheus-ops-read',
    cleanVaultBucket: 'clean-vault',
  } as const;
  it('[ADR-S-T8-09] azure: a reader with readLink only, and no secret at all (it signs with the managed identity)', async () => {
    const asked: string[] = [];
    const reader = await openVaultReader(
      {
        kind: 'azure-blob',
        accountUrl: 'https://promvault.blob.core.windows.net',
        publicEndpoint: 'https://blob.prometheus.example',
        identityClientId: '00000000-0000-4000-8000-000000000001',
        cleanVaultBucket: 'clean-vault',
      },
      secretsOf({}, asked),
    );
    expect(asked).toEqual([]);
    expect(Object.keys(reader?.port ?? {})).toEqual(['readLink']);
  });
  it('one secret, a reader with readLink only', async () => {
    const asked: string[] = [];
    const reader = await openVaultReader(
      config,
      secretsOf({ s3_ops_read_secret_access_key: 'k'.repeat(32), s3_secret_access_key: 'app' }, asked),
    );
    expect(asked).toEqual([S3_OPS_READ_KEY]);
    expect(Object.keys(reader?.port ?? {})).toEqual(['readLink']);
    reader?.destroy();
  });
  it('not configured: no reader and no secret is read; configured without its key: the boot fails', async () => {
    const asked: string[] = [];
    expect(await openVaultReader(undefined, secretsOf({}, asked))).toBeUndefined();
    expect(asked).toEqual([]);
    await expect(openVaultReader(config, secretsOf({}))).rejects.toBeInstanceOf(SecretNotFoundError);
  });
  it('fitness: the composition names neither the application key nor the curator key nor a full adapter', () => {
    const source = read('../src/composition/ops-api.ts');
    for (const forbidden of [
      's3_secret_access_key',
      's3_app_secret_access_key',
      's3_curator_secret_access_key',
      'S3VaultBlobStore',
    ])
      expect(source.includes(forbidden), forbidden).toBe(false);
  });
});
