import { z } from 'zod';
import { ConfigError, type Refusals } from './errors.js';
import { AbsolutePath } from './env-types.js';
import type { InfraProfile } from './profile.js';

/** Valkey coordinates for processes that publish / read Slice Cards (ephemeral cache, never authoritative). */
const CacheEnv = z.object({ VALKEY_URL: z.url({ protocol: /^rediss?$/ }) });

export interface CacheConfig {
  readonly valkeyUrl: string;
  /** The CA of a `rediss://` Valkey on our own PKI (production). */
  readonly valkeyCaPath?: string;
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
 * ADR-S-T8-01 `VALKEY_TLS_REQUIRED` and ruling P4/P5 correction 1 (`VALKEY_PASSWORD_IN_URL`): in a production profile the URL is `rediss://` and carries NO credential (the password is the
 * `valkey_password` secret file, which the entry joins to the URL in memory with {@link valkeyUrlWithPassword}: compose cannot read a file init wrote into a volume, and an environment value shows in
 * `docker inspect`). Self-hosted also names the CA to trust. The messages name the variable and never the URL.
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
  if (url.password !== '' || url.username !== '')
    refusals.add(
      'VALKEY_PASSWORD_IN_URL',
      `VALKEY_URL: must carry no credential when INFRA_PROFILE=${profile} (the password is the valkey_password secret)`,
    );
  if (profile === 'self-hosted' && input.caPath === undefined)
    refusals.add(
      'VALKEY_TLS_REQUIRED',
      'VALKEY_CA_PATH: required when INFRA_PROFILE=self-hosted (the stack CA)',
    );
}

/**
 * The URL a production process connects with: the configured credential-free `rediss://` URL plus the `valkey_password` secret, built in memory only (never in an environment variable, a log line or an
 * error text). Throws without echoing either part.
 */
export function valkeyUrlWithPassword(url: string, password: string): string {
  if (password === '') throw new ConfigError(['valkey_password: the secret is empty']);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigError(['VALKEY_URL: not a URL']);
  }
  parsed.username = '';
  parsed.password = password;
  return parsed.toString();
}
