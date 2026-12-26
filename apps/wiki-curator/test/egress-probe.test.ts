import { describe, expect, it } from 'vitest';
import { ConfigError, loadProdCuratorConfig, type DenyCanary } from '@prometheus/config';
import type { GuardOutcome } from '../src/ops/egress-isolation.js';
import { runEgressProbe } from '../src/ops/egress-probe.js';

/** [ADR-S-T8-16 Decision 4 items 1, 2, 5] the canary setting of the azure profile and the matrix `--egress-probe` prints. */
const ENV = {
  INFRA_PROFILE: 'azure',
  PG_HOST: 'pg.internal',
  PG_PORT: '5432',
  PG_DATABASE: 'prometheus',
  PG_SSLMODE: 'verify-full',
  PUBLIC_BASE_DOMAIN: 'prometheusedu.eu',
  VENDOR_MODE: 'live',
  AI_MODE: 'live',
  OPENAI_PII_ALLOWED_HOSTS: '*.openai.azure.com',
  VERTEX_PII_ALLOWED_HOSTS: 'aiplatform.googleapis.com',
  VALKEY_URL: 'rediss://valkey.internal:10000',
  AZURE_BLOB_ACCOUNT_URL: 'https://promwiki.blob.core.windows.net',
  AZURE_KEY_VAULT_URL: 'https://kv-example.vault.azure.net',
  AZURE_CLIENT_ID: '00000000-0000-4000-8000-000000000001',
  EGRESS_DENY_CANARIES: '10.40.0.10:443,10.40.8.5:443',
};
const codes = (canaries: string | undefined): readonly string[] => {
  try {
    loadProdCuratorConfig({ ...ENV, EGRESS_DENY_CANARIES: canaries });
    return [];
  } catch (error) {
    return error instanceof ConfigError ? error.codes : ['OTHER'];
  }
};

describe('[ADR-S-T8-16] EGRESS_DENY_CANARIES', () => {
  it('two addresses parse (control)', () => {
    expect(loadProdCuratorConfig(ENV)).toMatchObject({
      profile: 'azure',
      egressDenyCanaries: [
        { host: '10.40.0.10', port: 443 },
        { host: '10.40.8.5', port: 443 },
      ],
    });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['only one', '10.40.0.10:443'],
    ['the same one twice', '10.40.0.10:443,10.40.0.10:443'],
    ['a name', 'core.internal:443,10.40.8.5:443'],
    ['no port', '10.40.0.10,10.40.8.5:443'],
    ['a port out of range', '10.40.0.10:70000,10.40.8.5:443'],
    ['an empty entry', '10.40.0.10:443,,10.40.8.5:443'],
  ])('%s: EGRESS_CANARY_MISSING', (_what, value) => {
    expect(codes(value)).toEqual(['EGRESS_CANARY_MISSING']);
  });
});

describe('[ADR-S-T8-16] --egress-probe', () => {
  const config = loadProdCuratorConfig(ENV);
  /** A network that drops the private addresses, answers the stores and the public web, and refuses the rest. */
  const guarded = ({ host, port }: DenyCanary): Promise<GuardOutcome> =>
    Promise.resolve(
      host.startsWith('10.') ? 'DROPPED' : host.startsWith('169.') || port === 80 ? 'REFUSED' : 'CONNECTED',
    );

  it('a guarded curator: every row holds, and the rows name the deny and the allow side', async () => {
    const matrix = await runEgressProbe(config, guarded);
    expect(matrix.ok).toBe(true);
    expect(matrix.rows.map((row) => `${row.expect} ${row.host}:${String(row.port)}`)).toEqual([
      'DROPPED 10.40.0.10:443',
      'DROPPED 10.40.8.5:443',
      'BLOCKED 169.254.169.254:80',
      'BLOCKED example.com:80',
      'CONNECTED pg.internal:5432',
      'CONNECTED valkey.internal:10000',
      'CONNECTED promwiki.blob.core.windows.net:443',
      'CONNECTED kv-example.vault.azure.net:443',
      'CONNECTED example.com:443',
    ]);
  });

  it.each([
    ['without rules everything connects', () => 'CONNECTED' as const, 4],
    ['cut off, nothing connects', () => 'DROPPED' as const, 5],
    ['a refused canary is not a dropped one', () => 'REFUSED' as const, 7],
  ])('CONTROL: %s', async (_what, outcome, red) => {
    const matrix = await runEgressProbe(config, () => Promise.resolve(outcome()));
    expect(matrix.ok).toBe(false);
    expect(matrix.rows.filter((row) => !row.ok)).toHaveLength(red);
  });
});
