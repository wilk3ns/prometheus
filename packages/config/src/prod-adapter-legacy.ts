import { z } from 'zod';
import { CsvIds } from './env-types.js';
import { ElevenLabsEnvShape, resolveElevenLabs, type ElevenLabsSettings } from './elevenlabs.js';
import { ConfigError } from './errors.js';

/**
 * LEGACY production adapter configuration, read only by `apps/core/src/composition/prod.ts` as it stood before T8. T8 P4 replaces that composition with
 * `buildProdAdapters(config, secrets)` over `ProdCoreConfig.vendors` (capability toggles), and this loader leaves with it. Nothing else may use it.
 * Secrets themselves (Turnstile secret, ElevenLabs key, webhook secrets, mail credentials) are read through SecretsPort, never from the environment.
 */
const ProdAdapterEnv = z.object({
  VALKEY_URL: z.url({ protocol: /^rediss$/, message: 'production Valkey requires TLS (rediss://)' }),
  GOOGLE_OIDC_CLIENT_IDS: CsvIds,
  APPLE_OIDC_CLIENT_IDS: CsvIds,
  /** Hostnames Turnstile tokens must have been solved on (LOW-1). */
  TURNSTILE_HOSTNAMES: CsvIds,
  MAIL_PROVIDER: z.literal('RESEND'),
  MAIL_FROM: z.string().min(3).max(256),
  ...ElevenLabsEnvShape,
});

export interface ProdAdapterConfig {
  readonly valkeyUrl: string;
  readonly oidcClientIds: { readonly GOOGLE: readonly string[]; readonly APPLE: readonly string[] };
  readonly turnstileHostnames: readonly string[];
  /** Production is the Resend HTTP API only (TC-19 F-19); Mailpit SMTP is a local adapter. */
  readonly mail: { readonly provider: 'RESEND'; readonly from: string };
  readonly elevenlabs: ElevenLabsSettings;
}

export function loadProdAdapterConfig(env: Readonly<Record<string, string | undefined>>): ProdAdapterConfig {
  const parsed = ProdAdapterEnv.safeParse(env);
  if (!parsed.success)
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || 'MAIL_PROVIDER'}: ${i.message}`),
    );
  const e = parsed.data;
  const voice = resolveElevenLabs(e);
  if (voice.problems.length > 0) throw new ConfigError(voice.problems);
  return {
    valkeyUrl: e.VALKEY_URL,
    oidcClientIds: { GOOGLE: e.GOOGLE_OIDC_CLIENT_IDS, APPLE: e.APPLE_OIDC_CLIENT_IDS },
    turnstileHostnames: e.TURNSTILE_HOSTNAMES,
    mail: { provider: 'RESEND', from: e.MAIL_FROM },
    elevenlabs: voice.settings,
  };
}
