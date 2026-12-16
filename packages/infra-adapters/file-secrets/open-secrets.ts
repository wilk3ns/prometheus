import type { SecretsLocation } from '@prometheus/contracts';
import type { SecretsPort } from '@prometheus/infra-ports';
import { FileSecretsAdapter } from './file-secrets.js';

/** A secrets location this build cannot open: the Key Vault port arrives with T8 P16. A refusal by name (`SECRETS_KEY_VAULT_UNAVAILABLE`), never a fallback to a directory. */
export class SecretsLocationUnavailableError extends Error {
  override readonly name = 'SecretsLocationUnavailableError';
  readonly code = 'SECRETS_KEY_VAULT_UNAVAILABLE';
  constructor() {
    super(
      'SECRETS_KEY_VAULT_UNAVAILABLE: the Key Vault secrets port arrives with T8 P16; only a secrets directory opens today',
    );
  }
}

/**
 * THE way a production process opens its secrets (core, ops-api, migrate): a directory is read by the hardened {@link FileSecretsAdapter} in production mode (modes 0400/0440 only, no
 * placeholder, no path escape, only the names in `allowed`); a Key Vault is refused by name until P16. A process never builds a `FileSecretsAdapter` of its own.
 */
export function openSecrets(location: SecretsLocation, allowed: readonly string[]): SecretsPort {
  switch (location.kind) {
    case 'dir':
      return new FileSecretsAdapter({ dir: location.dir, allowed, mode: 'production' });
    case 'key-vault':
      throw new SecretsLocationUnavailableError();
  }
}
