import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { StripeReadPayments } from '@prometheus/infra-adapters/stripe';
import { STRIPE_OPS_READ_KEY, openStripeReadPort } from '../src/composition/ops-api.js';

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
