import { SecretNotFoundError } from '@prometheus/infra-ports';

/**
 * What every production secrets reader enforces, whatever the secrets are kept in (a directory, a Key Vault): the closed charset of a name, the allow-list of the process, and the value rules (no
 * placeholder, a minimum length for the secrets whose value is the whole protection). One copy, so the two adapters cannot drift apart.
 */
export type SecretsAccessCode =
  | 'SECRET_PATH_ESCAPE'
  | 'SECRET_MODE_INSECURE'
  | 'SECRET_PLACEHOLDER'
  | 'SECRET_NOT_ALLOWED'
  | 'SECRET_TOO_SHORT';

export class SecretAccessError extends Error {
  override readonly name = 'SecretAccessError';
  constructor(
    readonly code: SecretsAccessCode,
    readonly secretName: string,
  ) {
    super(`${code}: secret '${secretName}'`);
  }
}

/**
 * The secrets location could not be read at all (the vault is unreachable, refuses the identity, or has no identity to ask with). A refusal by name; the vendor's own message can carry the vault URL and
 * the identity, so it is dropped.
 */
export class SecretsLocationUnavailableError extends Error {
  override readonly name = 'SecretsLocationUnavailableError';
  readonly code = 'SECRETS_KEY_VAULT_UNAVAILABLE';
  constructor(readonly status?: number) {
    super(
      `SECRETS_KEY_VAULT_UNAVAILABLE: the Key Vault did not answer this process (${status === undefined ? 'no HTTP answer' : `HTTP ${String(status)}`})`,
    );
  }
}

const SECRET_NAME = /^[a-z0-9_]{1,64}$/;
const PLACEHOLDER_PREFIXES = 'dev_|changeme|placeholder';
const PLACEHOLDER = new RegExp(`^(${PLACEHOLDER_PREFIXES})`, 'i');

/**
 * What every generator draws again: a value the reader refuses, and one that begins with `-` (one base64url value in 64), which a program that is handed it as an argument takes for an option. The reader
 * does NOT refuse the second kind: such a value may be in use. Written for both `RegExp` and `grep -E`, so the generator that runs in a shell cannot drift from the others.
 */
export const REDRAW_PREFIX_PATTERN = `^(-|${PLACEHOLDER_PREFIXES})`;
const REDRAW = new RegExp(REDRAW_PREFIX_PATTERN, 'i');

/**
 * R1 early read M-3: the secrets whose value is the whole protection (database and cache passwords, peppers, HMAC keys, the object-store keys) must be at least this many characters. The stack's own generator
 * writes 32 characters (24 random bytes in base64url) or more, so a shorter value is an operator's typed word, not a key.
 */
export const MIN_STRONG_SECRET_CHARS = 32;
const STRONG_SECRETS: ReadonlySet<string> = new Set([
  'pg_admin_password',
  'app_core_db_password',
  'dbos_sys_db_password',
  'wiki_writer_db_password',
  'tel_ingest_login_db_password',
  'ops_api_server_db_password',
  'valkey_password',
  's3_secret_access_key',
  's3_ops_read_secret_access_key',
  's3_curator_secret_access_key',
  'identity_email_pepper',
  'identity_anchor_pepper',
  'identity_ip_pepper',
  'commerce_signal_pepper',
  'commerce_mrz_pepper',
  'compliance_digest_key',
  'feedback_prompt_hmac_key',
  'msg_recipient_hmac_key',
  'ops_audit_ip_hmac_key',
  'unsubscribe_token_key',
  'reminder_mute_key',
  'telegram_webhook_secret',
  'telegram_callback_hmac_key',
  'voice_tool_shared_secret',
  'minio_root_password',
  'erasures_export_passphrase',
]);

/** The secrets that deliberately carry no length rule here, and who judges their value instead. */
const JUDGED_ELSEWHERE: Readonly<Record<string, 'loader' | 'vendor'>> = Object.freeze({
  // the loader reads the key's own format (JWK, PEM, 32 bytes in hex, `whsec_`)
  jwt_es256_private_jwk: 'loader',
  ops_session_es256_private_jwk: 'loader',
  sandbox_job_signing_private_jwk: 'loader',
  http_tls_cert_pem: 'loader',
  http_tls_key_pem: 'loader',
  msg_recipient_seal_key_1: 'loader',
  resend_webhook_secret: 'loader',
  // the vendor or the mail provider chose the value and its length; a wrong one is refused by them
  resend_api_key: 'vendor',
  smtp_password: 'vendor',
  turnstile_secret_key: 'vendor',
  elevenlabs_api_key: 'vendor',
  voice_webhook_hmac_secret: 'vendor',
  stripe_secret_key: 'vendor',
  stripe_webhook_secret: 'vendor',
  stripe_ops_read_key: 'vendor',
  telegram_bot_token: 'vendor',
  ops_alert_bot_token: 'vendor',
  ops_alert_chat_id: 'vendor',
  openai_api_key: 'vendor',
  gemini_api_key: 'vendor',
});

/** What was decided about the strength of `name`: a minimum length, somebody else's check, or nothing yet. Every name a process or the command line handles must have a decision (registry test). */
export type SecretStrength = { readonly minimumChars: number } | { readonly judgedBy: 'loader' | 'vendor' };
export function secretStrength(name: string): SecretStrength | undefined {
  if (STRONG_SECRETS.has(name)) return { minimumChars: MIN_STRONG_SECRET_CHARS };
  const judgedBy = Object.hasOwn(JUDGED_ELSEWHERE, name) ? JUDGED_ELSEWHERE[name] : undefined;
  return judgedBy === undefined ? undefined : { judgedBy };
}

/** The minimum length the strength rule demands of `name`, or `undefined` when the name carries no such rule. */
export function minimumSecretChars(name: string): number | undefined {
  const strength = secretStrength(name);
  return strength !== undefined && 'minimumChars' in strength ? strength.minimumChars : undefined;
}

/** A value that is a development leftover or an empty template line must never reach a production process. */
export function isPlaceholderSecret(value: string): boolean {
  return value === '' || PLACEHOLDER.test(value);
}

/** Would a generator draw this value again ({@link REDRAW_PREFIX_PATTERN})? */
export const isRedrawnSecret = (value: string): boolean => value === '' || REDRAW.test(value);

/** The name rules, before anything is read: a name outside the charset does not exist, one outside the allow-list is refused even when the store holds it. */
export function assertSecretName(name: string, allowed: ReadonlySet<string> | undefined): void {
  if (!SECRET_NAME.test(name)) throw new SecretNotFoundError(name);
  if (allowed !== undefined && !allowed.has(name)) throw new SecretAccessError('SECRET_NOT_ALLOWED', name);
}

/** The value rules of a production secret. */
export function assertProductionSecret(name: string, value: string): void {
  if (isPlaceholderSecret(value)) throw new SecretAccessError('SECRET_PLACEHOLDER', name);
  const minimum = minimumSecretChars(name);
  if (minimum !== undefined && value.length < minimum) throw new SecretAccessError('SECRET_TOO_SHORT', name);
}
