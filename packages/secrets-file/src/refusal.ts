import { SecretFormatError, SecretNotFoundError } from '@prometheus/infra-ports';
import { SecretAccessError } from './file-secrets.js';
import { SecretsLocationUnavailableError } from './open-secrets.js';

/**
 * What a secrets failure means at boot: the codes and the plain messages (never a value) of a refusal, or `undefined` for an error that is not one. A secret that may not be read, is missing or
 * has the wrong format is a refusal to start; the entries of every service that opens secrets turn this into their one `BOOT_REFUSED` line, so the mapping exists once.
 */
export function secretsRefusal(
  error: unknown,
): { readonly codes: string[]; readonly issues: string[] } | undefined {
  if (
    error instanceof SecretAccessError ||
    error instanceof SecretsLocationUnavailableError ||
    error instanceof SecretFormatError
  )
    return { codes: [error.code], issues: [error.message] };
  if (error instanceof SecretNotFoundError) return { codes: ['SECRET_MISSING'], issues: [error.message] };
  return undefined;
}
