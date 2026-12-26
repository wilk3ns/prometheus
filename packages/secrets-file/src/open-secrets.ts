import type { SecretsLocation } from '@prometheus/contracts';
import type { SecretsPort } from '@prometheus/infra-ports';
import { FileSecretsAdapter } from './file-secrets.js';
import { AzureKeyVaultSecretsAdapter, openKeyVault } from './key-vault-secrets.js';

/**
 * THE way a production process opens its secrets (core, ops-api, curator, web-ssr, migrate): a directory is read by the hardened {@link FileSecretsAdapter} in production mode (modes 0400/0440 only, no
 * placeholder, no path escape), a Key Vault by {@link AzureKeyVaultSecretsAdapter} with the process's managed identity. Both read only the names in `allowed`. A process never builds an adapter of its own.
 */
export function openSecrets(location: SecretsLocation, allowed: readonly string[]): SecretsPort {
  switch (location.kind) {
    case 'dir':
      return new FileSecretsAdapter({ dir: location.dir, allowed, mode: 'production' });
    case 'key-vault':
      return new AzureKeyVaultSecretsAdapter({
        allowed,
        open: () => openKeyVault(location.vaultUrl, location.identityClientId),
      });
  }
}
