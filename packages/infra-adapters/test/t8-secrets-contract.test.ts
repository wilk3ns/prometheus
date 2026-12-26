import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AzureKeyVaultSecretsAdapter,
  FileSecretsAdapter,
  keyVaultName,
  openSecrets,
  SecretsLocationUnavailableError,
  secretsRefusal,
} from '../file-secrets/index.js';
import { secretsContract } from './support/secrets-contract.js';

const httpError = (statusCode: number): Error =>
  Object.assign(new Error('https://kv-example.vault.azure.net refused identity 1234'), { statusCode });

/** The vault as its client answers: values by Key Vault name, 404 for the rest; every request is recorded. */
function vault(held: Readonly<Record<string, string>>) {
  const asked: string[] = [];
  const values = new Map(Object.entries(held).map(([name, value]) => [keyVaultName(name), value]));
  return {
    asked,
    reader: {
      getSecret: (name: string) => {
        asked.push(name);
        const value = values.get(name);
        return value === undefined ? Promise.reject(httpError(404)) : Promise.resolve({ value });
      },
    },
  };
}

secretsContract(
  'Azure Key Vault',
  (held, allowed) =>
    new AzureKeyVaultSecretsAdapter({ allowed, open: () => Promise.resolve(vault(held).reader) }),
);

// the production file reader checks POSIX modes, which the Windows dev host does not have: these rows run on Linux (CI and the images)
if (process.platform !== 'win32')
  secretsContract('files', (held, allowed) => {
    const dir = mkdtempSync(join(tmpdir(), 'prom-t8-contract-'));
    for (const [name, value] of Object.entries(held)) {
      writeFileSync(join(dir, name), value);
      chmodSync(join(dir, name), 0o400);
    }
    return new FileSecretsAdapter({ dir, allowed, mode: 'production' });
  });

describe('[ADR-S-T8-02][ADR-S-T8-09] AzureKeyVaultSecretsAdapter', () => {
  it('maps `_` to `-` and asks the vault once per secret, also for concurrent reads', async () => {
    const v = vault({ app_core_db_password: 'y'.repeat(40) });
    const port = new AzureKeyVaultSecretsAdapter({
      allowed: ['app_core_db_password'],
      open: () => Promise.resolve(v.reader),
    });
    await Promise.all([port.getSecret('app_core_db_password'), port.getSecret('app_core_db_password')]);
    await port.getSecret('app_core_db_password');
    expect(v.asked).toEqual(['app-core-db-password']);
  });

  it('opens nothing for a refused name', async () => {
    let opened = 0;
    const port = new AzureKeyVaultSecretsAdapter({
      allowed: ['valkey_password'],
      open: () => {
        opened += 1;
        return Promise.resolve(vault({}).reader);
      },
    });
    await expect(port.getSecret('stripe_secret_key')).rejects.toMatchObject({ code: 'SECRET_NOT_ALLOWED' });
    expect(opened).toBe(0);
  });

  it.each([
    ['403', httpError(403), 403],
    [
      'no answer at all',
      new Error('ManagedIdentityCredential: https://kv-example.vault.azure.net'),
      undefined,
    ],
  ])(
    '%s: a named boot refusal without the vendor text, and the failure is not kept',
    async (_n, thrown, status) => {
      const v = vault({ resend_api_key: 're-value' });
      let down = true;
      const port = new AzureKeyVaultSecretsAdapter({
        allowed: ['resend_api_key'],
        open: () =>
          Promise.resolve({
            getSecret: (name: string) => (down ? Promise.reject(thrown) : v.reader.getSecret(name)),
          }),
      });
      const error = await port.getSecret('resend_api_key').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SecretsLocationUnavailableError);
      expect((error as SecretsLocationUnavailableError).status).toBe(status);
      expect(secretsRefusal(error)?.codes).toEqual(['SECRETS_KEY_VAULT_UNAVAILABLE']);
      expect(String(error)).not.toMatch(/vault\.azure|1234/);
      down = false;
      expect(await port.getSecret('resend_api_key')).toBe('re-value');
    },
  );

  it('openSecrets: a Key Vault location opens this adapter, with the allow-list, and touches no network', async () => {
    const port = openSecrets(
      {
        kind: 'key-vault',
        vaultUrl: 'https://kv-example.vault.azure.net',
        identityClientId: '00000000-0000-4000-8000-000000000001',
      },
      ['valkey_password'],
    );
    expect(port).toBeInstanceOf(AzureKeyVaultSecretsAdapter);
    await expect(port.getSecret('stripe_secret_key')).rejects.toMatchObject({ code: 'SECRET_NOT_ALLOWED' });
  });
});
