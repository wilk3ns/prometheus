import type { SecretsLocation } from '@prometheus/contracts';
import type { Refusals } from './errors.js';
import type { InfraProfile } from './profile.js';

export type { SecretsLocation } from '@prometheus/contracts';

/**
 * Which secrets location a profile names: `azure` its Key Vault (`AZURE_KEY_VAULT_URL`) and the managed identity it asks with (`AZURE_CLIENT_ID`), every other profile a directory (`SECRETS_DIR`). One rule for the core and the ops-api; the value is
 * validated by the schema of each loader (an absolute path, an https URL). A missing variable is recorded as a plain issue and the result is `undefined`.
 */
export function resolveSecretsLocation(
  profile: InfraProfile,
  vars: {
    readonly SECRETS_DIR?: string | undefined;
    readonly AZURE_KEY_VAULT_URL?: string | undefined;
    readonly AZURE_CLIENT_ID?: string | undefined;
  },
  refusals: Refusals,
): SecretsLocation | undefined {
  if (profile === 'azure') {
    if (vars.AZURE_KEY_VAULT_URL !== undefined && vars.AZURE_CLIENT_ID !== undefined)
      return {
        kind: 'key-vault',
        vaultUrl: vars.AZURE_KEY_VAULT_URL,
        identityClientId: vars.AZURE_CLIENT_ID,
      };
    for (const name of ['AZURE_KEY_VAULT_URL', 'AZURE_CLIENT_ID'] as const)
      if (vars[name] === undefined) refusals.addPlain(`${name}: required when INFRA_PROFILE=azure`);
    return undefined;
  }
  if (vars.SECRETS_DIR !== undefined) return { kind: 'dir', dir: vars.SECRETS_DIR };
  refusals.addPlain(`SECRETS_DIR: required when INFRA_PROFILE=${profile}`);
  return undefined;
}
