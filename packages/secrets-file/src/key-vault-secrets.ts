import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { assertProductionSecret, assertSecretName, SecretsLocationUnavailableError } from './rules.js';

/** The one call this adapter makes; `@azure/keyvault-secrets` `SecretClient` has this shape. */
export interface KeyVaultReader {
  getSecret(name: string): Promise<{ readonly value?: string | undefined }>;
}

export interface KeyVaultSecretsOptions {
  /** The names this process may read; anything else is `SECRET_NOT_ALLOWED` before a request is made. */
  readonly allowed: readonly string[];
  /** Opened on the first read, so a process that never reads a vault never loads the vendor SDK. */
  readonly open: () => Promise<KeyVaultReader>;
}

/** A Key Vault name holds letters, digits and `-`; ours hold no `-`, so the map is one to one. */
export const keyVaultName = (name: string): string => name.replaceAll('_', '-');

const statusOf = (error: unknown): number | undefined =>
  typeof error === 'object' && error !== null && 'statusCode' in error && typeof error.statusCode === 'number'
    ? error.statusCode
    : undefined;

/**
 * The Azure SecretsPort (ADR-S-T8-02, ADR-S-T8-09): Key Vault, asked with the managed identity of the container. Same allow-list and value rules as the file reader. A value that was read once is kept in
 * memory for the life of the process (a rotation is a restart, as with the files); a failure is not kept.
 */
export class AzureKeyVaultSecretsAdapter implements SecretsPort {
  private readonly allowed: ReadonlySet<string>;
  private readonly cache = new Map<string, Promise<string>>();
  private reader: Promise<KeyVaultReader> | undefined;

  constructor(private readonly options: KeyVaultSecretsOptions) {
    this.allowed = new Set(options.allowed);
  }

  // async, so that a refused name is a rejection like every other failure
  async getSecret(name: string): Promise<string> {
    assertSecretName(name, this.allowed);
    const known = this.cache.get(name);
    if (known !== undefined) return known;
    const reading = this.read(name);
    this.cache.set(name, reading);
    try {
      return await reading;
    } catch (error) {
      this.cache.delete(name);
      throw error;
    }
  }

  private async read(name: string): Promise<string> {
    let value: string | undefined;
    try {
      const reader = await (this.reader ??= this.options.open());
      value = (await reader.getSecret(keyVaultName(name))).value;
    } catch (error) {
      const status = statusOf(error);
      if (status === 404) throw new SecretNotFoundError(name);
      this.reader = undefined;
      throw new SecretsLocationUnavailableError(status);
    }
    if (value === undefined) throw new SecretNotFoundError(name);
    const text = value.replace(/\r?\n$/, '');
    assertProductionSecret(name, text);
    return text;
  }
}

/** The real vault, with the user-assigned identity `identityClientId`. The SDK is loaded here and nowhere else. */
export async function openKeyVault(vaultUrl: string, identityClientId: string): Promise<KeyVaultReader> {
  const [{ ManagedIdentityCredential }, { SecretClient }] = await Promise.all([
    import('@azure/identity'),
    import('@azure/keyvault-secrets'),
  ]);
  return new SecretClient(vaultUrl, new ManagedIdentityCredential({ clientId: identityClientId }));
}
