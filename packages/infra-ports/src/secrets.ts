export class SecretNotFoundError extends Error {
  override readonly name = 'SecretNotFoundError';
  constructor(readonly secretName: string) {
    super(`Secret '${secretName}' is not available`);
  }
}

/**
 * A secret whose VALUE is not what its name promises (not JSON, not a P-256 private JWK, ...). The message names the secret and the rule, never a character of the value: a boot log line that
 * carried the first characters of a private key (a pasted PEM fed to a JSON parser does exactly that) is a leak. `reason` is a fixed phrase chosen by the caller.
 */
export class SecretFormatError extends Error {
  override readonly name = 'SecretFormatError';
  readonly code = 'SECRET_FORMAT';
  constructor(
    readonly secretName: string,
    reason: string,
  ) {
    super(`Secret '${secretName}' ${reason}`);
  }
}

/** `JSON.parse` of a secret value with the failure reduced to a {@link SecretFormatError}: the parser's own message quotes the start of its input and is dropped. */
export function parseSecretJson(secretName: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SecretFormatError(secretName, 'is not valid JSON');
  }
}

/** Read-only secret lookup (Key Vault in prod, `./.secrets/<name>` files locally). */
export interface SecretsPort {
  /** @throws SecretNotFoundError when the secret does not exist. */
  getSecret(name: string): Promise<string>;
}
