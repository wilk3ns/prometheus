import { describe, expect, it } from 'vitest';
import { FileSecretsAdapter, openSecrets, SecretAccessError } from '@prometheus/infra-adapters/file-secrets';

/**
 * [P5b-2 s5][GEO-AZURE s2] one `openSecrets(location, allowed)` factory for core, ops-api and migrate: a directory opens the hardened production-mode reader limited to the allow-list (a Key Vault:
 * `t8-secrets-contract.test.ts`). (File modes are the Linux-only rows of `t8-file-secrets.test.ts`.)
 */
describe('[P5b-2 s5] openSecrets', () => {
  it('a directory location opens the production file reader, and a name outside the allow-list is refused before any file is read', async () => {
    const secrets = openSecrets({ kind: 'dir', dir: '/run/prometheus/secrets' }, ['valkey_password']);
    expect(secrets).toBeInstanceOf(FileSecretsAdapter);
    const error = await secrets.getSecret('stripe_secret_key').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SecretAccessError);
    expect((error as SecretAccessError).code).toBe('SECRET_NOT_ALLOWED');
  });
});
