import { z } from 'zod';
import { loadDeploymentAiConfig, type AiConfig } from './ai.js';
import { checkValkeyTls, ValkeyCaEnvShape } from './cache.js';
import { loadWikiCuratorConfig, type AzureInfraConfig, type SelfHostedInfraConfig } from './env.js';
import { ConfigError, Refusals } from './errors.js';
import { InfraProfileEnv, isProduction } from './profile.js';
import { loadDeployment } from './rehearsal.js';
import { removedKeyRefusals } from './removed-keys.js';
import type { SecretsLocation } from './secrets-location.js';

const ProdCuratorEnv = z.object({
  /** Credential-free `rediss://` URL: the password is the `valkey_password` secret, joined in memory by the entry. */
  VALKEY_URL: z.url({ protocol: /^rediss?$/ }),
  ...ValkeyCaEnvShape,
});

/** Everything the production wiki-curator process needs: the curator's own infrastructure, the model router, the card cache and where its secrets are. */
export type ProdCuratorConfig = (SelfHostedInfraConfig | AzureInfraConfig) & {
  readonly ai: AiConfig;
  readonly valkeyUrl: string;
  readonly valkeyCaPath?: string;
  readonly secrets: SecretsLocation;
};

/**
 * The production loader of the wiki-curator (`self-hosted` | `azure`), ADR-S-T8-01: the curator's own rules (Postgres and object store on verified TLS, no fixture hosts), a `rediss://` Valkey with
 * no credential in the URL, and the model-router rules of a deployment (replay only in a rehearsal, pinned applicant-data hosts in live). All violations are reported together.
 */
export function loadProdCuratorConfig(env: Readonly<Record<string, string | undefined>>): ProdCuratorConfig {
  const profile = InfraProfileEnv.safeParse(env['INFRA_PROFILE']);
  if (!profile.success || !isProduction(profile.data))
    throw new ConfigError([
      'INFRA_PROFILE: this entry runs the production profiles only (self-hosted, azure)',
    ]);
  const parsed = ProdCuratorEnv.safeParse(env);
  if (!parsed.success)
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`));
  const refusals = new Refusals();
  removedKeyRefusals(env, refusals);
  checkValkeyTls(profile.data, { url: parsed.data.VALKEY_URL, caPath: parsed.data.VALKEY_CA_PATH }, refusals);
  // the model rules depend on the deployment facts; the facts' own violations are recorded once, by the curator loader below
  const facts = loadDeployment(env, profile.data, new Refusals(), { edgeModeRequired: false });
  const ai = loadDeploymentAiConfig(env, facts, refusals);
  const base = loadWikiCuratorConfig(env, refusals);
  if (base.profile === 'dev-test' || ai === undefined)
    throw new ConfigError(['unreachable: a refusal is recorded whenever a part is absent']);
  return {
    ...base,
    ai,
    valkeyUrl: parsed.data.VALKEY_URL,
    ...(parsed.data.VALKEY_CA_PATH === undefined ? {} : { valkeyCaPath: parsed.data.VALKEY_CA_PATH }),
    secrets:
      base.profile === 'azure'
        ? {
            kind: 'key-vault',
            vaultUrl: base.azure.keyVaultUrl,
            identityClientId: base.azure.identityClientId,
          }
        : { kind: 'dir', dir: base.secretsDir },
  };
}
