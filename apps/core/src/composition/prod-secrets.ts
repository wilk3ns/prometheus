import type { OpsApiConfig, ProdCoreConfig } from '@prometheus/config';
import { TLS_SECRET_NAMES } from '@prometheus/serve';

/**
 * The secret NAMES each production process may read (ADR-S-T8-05). They are the allow-list handed to `openSecrets`: a name outside it is `SECRET_NOT_ALLOWED` even when a file by that name
 * is mounted, so a process never reads a secret that is not its own, and a capability that is switched off asks for none of its vendor's secrets. One place, so the list a service mounts, the list it
 * may read and the list a test pins cannot drift apart.
 */

/** Secrets the core reads whatever the toggles say: the database logins, the peppers and keys it owns, and the webhook secrets this stack generates itself. */
export const CORE_BASE_SECRETS = [
  'app_core_db_password',
  'dbos_sys_db_password',
  'tel_ingest_login_db_password',
  'identity_email_pepper',
  'identity_anchor_pepper',
  'identity_ip_pepper',
  'jwt_es256_private_jwk',
  'compliance_digest_key',
  'commerce_signal_pepper',
  'commerce_mrz_pepper',
  'feedback_prompt_hmac_key',
  'msg_recipient_hmac_key',
  'msg_recipient_seal_key_1',
  'unsubscribe_token_key',
  'reminder_mute_key',
  'resend_webhook_secret',
  'telegram_webhook_secret',
  'telegram_callback_hmac_key',
  'voice_tool_shared_secret',
  /** The Valkey password: the entry joins it to the credential-free `VALKEY_URL` in memory (ruling P4/P5 correction 1). */
  'valkey_password',
  /** What encrypts the exports of the erasure ledger (T8 P17.3). A backup carries it with the other secrets, so a restore can read them; it is never rotated: the exports of the last weeks need it. */
  'erasures_export_passphrase',
] as const;

/**
 * The listener's own certificate and key (`http_tls_cert_pem`, `http_tls_key_pem`; ruling P5b-4a). Infrastructure secrets like the database password: every production process reads them, whatever the
 * toggles say. They are NOT random bytes: the stack PKI issues them per service (leaf `core`, `ops-api`), so the secret-set generator skips them (`generateSecretSet`).
 */
export const LISTENER_TLS_SECRETS = TLS_SECRET_NAMES;

export function coreSecretNames(config: ProdCoreConfig): readonly string[] {
  const names: string[] = [...CORE_BASE_SECRETS, ...LISTENER_TLS_SECRETS];
  if (config.vaultBlobs?.kind === 's3') names.push('s3_secret_access_key');
  if (config.sandboxUrl !== undefined) names.push('sandbox_job_signing_private_jwk');
  const v = config.vendors;
  if (v.turnstile !== undefined) names.push('turnstile_secret_key');
  if (v.voice !== undefined) names.push('elevenlabs_api_key', 'voice_webhook_hmac_secret');
  if (v.payments) names.push('stripe_secret_key', 'stripe_webhook_secret');
  if (v.telegram) names.push('telegram_bot_token');
  if (v.opsAlerts) names.push('ops_alert_bot_token', 'ops_alert_chat_id');
  if (v.mail.provider === 'resend') names.push('resend_api_key');
  if (v.mail.provider === 'smtp' && v.mail.user !== undefined) names.push('smtp_password');
  if (config.ai.mode === 'live') names.push('openai_api_key', 'gemini_api_key');
  return names;
}

/** The ops-api: its own login, the session key, and the keys of the audit and the directory search. Its Stripe read key and S3 read key are optional (read only when present). */
export const OPS_API_SECRETS = [
  'ops_api_server_db_password',
  ...TLS_SECRET_NAMES,
  'valkey_password',
  'ops_session_es256_private_jwk',
  'compliance_digest_key',
  'msg_recipient_hmac_key',
  'ops_audit_ip_hmac_key',
  'identity_email_pepper',
  'stripe_ops_read_key',
  's3_ops_read_secret_access_key',
] as const;

/** The secrets of the core that the ops-api must never be able to read, and refuses to boot beside (ADR-S-T8-05; the scope probe itself is P8b). */
export const OPS_API_FORBIDDEN_SECRETS = [
  'jwt_es256_private_jwk',
  'stripe_secret_key',
  'stripe_webhook_secret',
  'sandbox_job_signing_private_jwk',
  'telegram_bot_token',
] as const;

export function opsApiSecretNames(config: OpsApiConfig): readonly string[] {
  // azure reads the vault with its managed identity: there is no key to hold
  return config.vaultReader?.kind === 'azure-blob'
    ? OPS_API_SECRETS.filter((name) => name !== 's3_ops_read_secret_access_key')
    : OPS_API_SECRETS;
}
