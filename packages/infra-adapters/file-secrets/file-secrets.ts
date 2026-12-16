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
  'SECRET_PATH_ESCAPE' | 'SECRET_MODE_INSECURE' | 'SECRET_PLACEHOLDER' | 'SECRET_NOT_ALLOWED';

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
const PLACEHOLDER = /^(dev_|changeme|placeholder)/i;

/** 0400 and 0440 only: an owner-only file, or one the service group may read. Anything wider, or any write bit, is insecure. */
export function isSecureSecretMode(mode: number): boolean {
  const permissions = mode & 0o777;
  return permissions === 0o400 || permissions === 0o440;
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
