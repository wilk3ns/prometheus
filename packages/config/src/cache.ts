import { z } from 'zod';
import { ConfigError, type Refusals } from './errors.js';
import { AbsolutePath } from './env-types.js';
import type { InfraProfile } from './profile.js';

/** Valkey coordinates for processes that publish / read Slice Cards (ephemeral cache, never authoritative). */
const CacheEnv = z.object({ VALKEY_URL: z.url({ protocol: /^rediss?$/ }) });

export interface CacheConfig {
  readonly valkeyUrl: string;
}

export function loadCacheConfig(env: Readonly<Record<string, string | undefined>>): CacheConfig {
  const parsed = CacheEnv.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || 'VALKEY_URL'}: ${i.message}`),
    );
  }
  return { valkeyUrl: parsed.data.VALKEY_URL };
}

/** The CA that signed Valkey's certificate (PKI-STACK root); passed to the client as `tls.ca`. Optional on `azure` (public CA). */
export const ValkeyCaEnvShape = { VALKEY_CA_PATH: AbsolutePath.optional() };

/**
 * ADR-S-T8-01 `VALKEY_TLS_REQUIRED`: in a production profile the URL is `rediss://` and carries a password (the store holds rate-limit and nonce state that must
 * not be readable or writable by whoever shares the network), and self-hosted names the CA to trust.
 */
export function checkValkeyTls(
  profile: InfraProfile,
  input: { readonly url: string; readonly caPath: string | undefined },
  refusals: Refusals,
): void {
  if (profile === 'dev-test') return;
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    refusals.addPlain('VALKEY_URL: not a URL');
    return;
  }
  if (url.protocol !== 'rediss:')
    refusals.add('VALKEY_TLS_REQUIRED', `VALKEY_URL: rediss:// is required when INFRA_PROFILE=${profile}`);
  if (url.password === '')
    refusals.add('VALKEY_TLS_REQUIRED', `VALKEY_URL: a password is required when INFRA_PROFILE=${profile}`);
  if (profile === 'self-hosted' && input.caPath === undefined)
    refusals.add(
      'VALKEY_TLS_REQUIRED',
      'VALKEY_CA_PATH: required when INFRA_PROFILE=self-hosted (the stack CA)',
    );
}
