import { isIPv4 } from 'node:net';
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
  /** azure: `ip:port` of targets the curator's network rules must drop, at least two, comma-separated (ADR-S-T8-16). */
  EGRESS_DENY_CANARIES: z.string().default(''),
});

/** An address that must not answer: a connect that does anything but time out means the egress rules are not there. */
export interface DenyCanary {
  readonly host: string;
  readonly port: number;
}

export const MIN_DENY_CANARIES = 2;

/** `undefined` unless every entry is an IPv4 address with a port and at least {@link MIN_DENY_CANARIES} different ones are named. A name is refused: it could resolve to somewhere that is dropped anyway. */
export function parseDenyCanaries(value: string): readonly DenyCanary[] | undefined {
  const entries = [...new Set(value.split(',').map((entry) => entry.trim()))];
  if (entries.length < MIN_DENY_CANARIES) return undefined;
  const canaries: DenyCanary[] = [];
  for (const entry of entries) {
    const [, host = '', digits = ''] = /^([^:]+):(\d{1,5})$/.exec(entry) ?? [];
    const port = Number(digits);
    if (!isIPv4(host) || port < 1 || port > 65_535) return undefined;
    canaries.push({ host, port });
  }
  return canaries;
}

/** Everything the production wiki-curator process needs: the curator's own infrastructure, the model router, the card cache and where its secrets are. */
export type ProdCuratorConfig = (
  SelfHostedInfraConfig | (AzureInfraConfig & { readonly egressDenyCanaries: readonly DenyCanary[] })
) & {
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
  const canaries = profile.data === 'azure' ? parseDenyCanaries(parsed.data.EGRESS_DENY_CANARIES) : [];
  if (canaries === undefined)
    refusals.add(
      'EGRESS_CANARY_MISSING',
      `EGRESS_DENY_CANARIES: at least ${String(MIN_DENY_CANARIES)} different ip:port entries are required when INFRA_PROFILE=azure`,
    );
  const base = loadWikiCuratorConfig(env, refusals);
  if (base.profile === 'dev-test' || ai === undefined || canaries === undefined)
    throw new ConfigError(['unreachable: a refusal is recorded whenever a part is absent']);
  const common = {
    ai,
    valkeyUrl: parsed.data.VALKEY_URL,
    ...(parsed.data.VALKEY_CA_PATH === undefined ? {} : { valkeyCaPath: parsed.data.VALKEY_CA_PATH }),
  };
  if (base.profile === 'self-hosted')
    return { ...base, ...common, secrets: { kind: 'dir', dir: base.secretsDir } };
  const { keyVaultUrl: vaultUrl, identityClientId } = base.azure;
  return {
    ...base,
    ...common,
    egressDenyCanaries: canaries,
    secrets: { kind: 'key-vault', vaultUrl, identityClientId },
  };
}
