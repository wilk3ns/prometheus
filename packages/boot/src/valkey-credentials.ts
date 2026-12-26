import { valkeyUrlWithPassword } from '@prometheus/config';
import type { SecretsPort } from '@prometheus/infra-ports';

/**
 * Ruling P4/P5 correction 1: the production configuration carries a credential-free `VALKEY_URL` (production refuses one with a password) and the password is the `valkey_password` secret file.
 * This joins them IN MEMORY, for the one process that connects: the result is never logged, never put in an environment variable and never in an error text.
 */
export async function withValkeyPassword<C extends { readonly valkeyUrl: string }>(
  config: C,
  secrets: SecretsPort,
): Promise<C> {
  return {
    ...config,
    valkeyUrl: valkeyUrlWithPassword(config.valkeyUrl, await secrets.getSecret('valkey_password')),
  };
}
