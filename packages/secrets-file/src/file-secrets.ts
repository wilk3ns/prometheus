import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';

/**
 * The self-hosted SecretsPort (ADR-S-T8-02): one file per secret in a per-service directory the init container filled. It is a hardened reader, because a
 * secret file is the one input an attacker who got a foothold in the container can aim: names are a closed charset, the real path must stay inside the
 * directory (a planted symlink is not followed out), the file must not be readable by group or others, and a value that looks like a development leftover is
 * refused. In `dev-test` the mode and placeholder checks are off (Windows has no POSIX modes and the dev secrets are `dev_...` by design).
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

export interface FileSecretsOptions {
  readonly dir: string;
  /** The names this process may read. Required in `production`: a name outside the list is `SECRET_NOT_ALLOWED` even if the file exists. */
  readonly allowed?: readonly string[];
  readonly mode: 'production' | 'dev-test';
}

const SECRET_NAME = /^[a-z0-9_]{1,64}$/;
/** Also the pattern a generator that runs in a shell redraws on (`grep -E`), so it cannot drift from the reader's rule. */
export const PLACEHOLDER_PREFIX_PATTERN = '^(dev_|changeme|placeholder)';
const PLACEHOLDER = new RegExp(PLACEHOLDER_PREFIX_PATTERN, 'i');

/** 0400 and 0440 only: an owner-only file, or one the service group may read. Anything wider, or any write bit, is insecure. */
export function isSecureSecretMode(mode: number): boolean {
  const permissions = mode & 0o777;
  return permissions === 0o400 || permissions === 0o440;
}

/**
 * R1 early read M-3: the secrets whose value is the whole protection (database and cache passwords, peppers, HMAC keys, the object-store keys) must be at least this many characters. The stack's own generator
 * writes 32 characters (24 random bytes in base64url) or more, so a shorter value is an operator's typed word, not a key. JWKs are checked by their loaders; vendor secrets by their vendors' formats.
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
]);

/** The minimum length the strength rule demands of `name`, or `undefined` when the name carries no such rule. */
export function minimumSecretChars(name: string): number | undefined {
  return STRONG_SECRETS.has(name) ? MIN_STRONG_SECRET_CHARS : undefined;
}

/** A value that is a development leftover or an empty template line must never reach a production process. */
export function isPlaceholderSecret(value: string): boolean {
  return value === '' || PLACEHOLDER.test(value);
}

export class FileSecretsAdapter implements SecretsPort {
  private readonly allowed: ReadonlySet<string> | undefined;

  constructor(private readonly options: FileSecretsOptions) {
    if (options.mode === 'production' && options.allowed === undefined)
      throw new RangeError('FileSecretsAdapter: production mode needs the allowed secret names');
    this.allowed = options.allowed === undefined ? undefined : new Set(options.allowed);
  }

  async getSecret(name: string): Promise<string> {
    if (!SECRET_NAME.test(name)) throw new SecretNotFoundError(name);
    if (this.allowed !== undefined && !this.allowed.has(name))
      throw new SecretAccessError('SECRET_NOT_ALLOWED', name);
    const production = this.options.mode === 'production';
    let path: string;
    try {
      const root = await realpath(this.options.dir);
      path = await realpath(join(this.options.dir, name));
      if (!path.startsWith(root.endsWith(sep) ? root : root + sep))
        throw new SecretAccessError('SECRET_PATH_ESCAPE', name);
      if (production && !isSecureSecretMode((await stat(path)).mode))
        throw new SecretAccessError('SECRET_MODE_INSECURE', name);
      const value = (await readFile(path, 'utf8')).replace(/\r?\n$/, '');
      if (value === '') {
        if (production) throw new SecretAccessError('SECRET_PLACEHOLDER', name);
        throw new SecretNotFoundError(name);
      }
      if (production && isPlaceholderSecret(value)) throw new SecretAccessError('SECRET_PLACEHOLDER', name);
      const minimum = minimumSecretChars(name);
      if (production && minimum !== undefined && value.length < minimum)
        throw new SecretAccessError('SECRET_TOO_SHORT', name);
      return value;
    } catch (error) {
      if (error instanceof SecretNotFoundError || error instanceof SecretAccessError) throw error;
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
        throw new SecretNotFoundError(name);
      }
      throw error;
    }
  }
}
