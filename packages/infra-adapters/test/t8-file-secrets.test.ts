import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SecretNotFoundError } from '@prometheus/infra-ports';
import {
  FileSecretsAdapter,
  SecretAccessError,
  isPlaceholderSecret,
  isRedrawnSecret,
  isSecureSecretMode,
  minimumSecretChars,
} from '../file-secrets/index.js';
import { FileSecretsAdapter as DevFileSecretsAdapter } from '../local/index.js';

/** [ADR-S-T8-02] the hardened secrets reader. POSIX modes do not exist on the Windows dev host, so the mode rule is proved on the pure function everywhere and on real files where modes exist. */
const posix = process.platform !== 'win32';
const make = (files: Record<string, string>, mode = 0o400): string => {
  const dir = mkdtempSync(join(tmpdir(), 'prom-t8-secrets-'));
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), value);
    if (posix) chmodSync(join(dir, name), mode);
  }
  return dir;
};
const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return 'NO_ERROR';
  } catch (error) {
    return error instanceof SecretAccessError
      ? error.code
      : error instanceof SecretNotFoundError
        ? 'NOT_FOUND'
        : 'OTHER';
  }
};

describe('isSecureSecretMode', () => {
  it.each([
    [0o400, true],
    [0o440, true],
    [0o100400, true],
    [0o600, false],
    [0o640, false],
    [0o444, false],
    [0o404, false],
    [0o200, false],
    [0o777, false],
    [0o000, false],
  ])('%o -> %s', (mode, expected) => {
    expect(isSecureSecretMode(mode)).toBe(expected);
  });
});

describe('isPlaceholderSecret', () => {
  it.each([
    ['dev_secret', true],
    ['DEV_x', true],
    ['changeme', true],
    ['changeme-please', true],
    ['placeholder', true],
    ['PlaceHolder1', true],
    ['', true],
    ['sk_live_abc', false],
    ['device_key_123', false],
    ['a-dev_value', false],
  ])('%j -> %s', (value, expected) => {
    expect(isPlaceholderSecret(value)).toBe(expected);
    expect(isRedrawnSecret(value)).toBe(expected);
  });

  it('[ENG-T8 P17.0] a value that begins with `-` is drawn again by a generator, but not refused by the reader: it may be in use', () => {
    expect([isRedrawnSecret('-device_key'), isPlaceholderSecret('-device_key')]).toEqual([true, false]);
    expect(isRedrawnSecret('a-device_key')).toBe(false);
  });
});

// on the Windows dev host every file reads as mode 0666, so the production end-to-end rows run where POSIX modes exist (the Linux CI and the images)
describe.skipIf(!posix)('[ADR-S-T8-02] FileSecretsAdapter in production mode', () => {
  it('rejects a production adapter built without the allowed names', () => {
    expect(() => new FileSecretsAdapter({ dir: tmpdir(), mode: 'production' })).toThrow(RangeError);
  });

  it('reads an allowed, owner-only, non-placeholder secret (CONTROL for every refusal below)', async () => {
    const dir = make({ stripe_key: 'sk_live_realvalue\n' });
    const secrets = new FileSecretsAdapter({ dir, allowed: ['stripe_key'], mode: 'production' });
    await expect(secrets.getSecret('stripe_key')).resolves.toBe('sk_live_realvalue');
  });

  it('SECRET_NOT_ALLOWED: a name outside the list is refused even when the file exists', async () => {
    const dir = make({ stripe_key: 'x1', other: 'x2' });
    const secrets = new FileSecretsAdapter({ dir, allowed: ['stripe_key'], mode: 'production' });
    expect(await codeOf(secrets.getSecret('other'))).toBe('SECRET_NOT_ALLOWED');
  });

  it.each(['../stripe_key', 'a/b', 'A_UPPER', 'with space', '', 'x'.repeat(65), '.hidden'])(
    'a name outside ^[a-z0-9_]{1,64}$ (%j) is not found, never read',
    async (name) => {
      const dir = make({ stripe_key: 'x1' });
      const secrets = new FileSecretsAdapter({ dir, allowed: [name, 'stripe_key'], mode: 'production' });
      expect(await codeOf(secrets.getSecret(name))).toBe('NOT_FOUND');
    },
  );

  it.each(['dev_secret', 'DEV_x', 'changeme', 'changeme-please', 'placeholder', 'PlaceHolder1', ''])(
    'SECRET_PLACEHOLDER: the value %j is refused',
    async (value) => {
      const dir = make({ stripe_key: value });
      const secrets = new FileSecretsAdapter({ dir, allowed: ['stripe_key'], mode: 'production' });
      expect(await codeOf(secrets.getSecret('stripe_key'))).toBe('SECRET_PLACEHOLDER');
    },
  );

  it('[R1 M-3] SECRET_TOO_SHORT: a password or key shorter than 32 characters is refused by name; 32 passes; a name with no strength rule is unaffected (control)', async () => {
    const strong = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
    const dir = make({
      app_core_db_password: strong.slice(0, 31),
      valkey_password: strong,
      stripe_key: 'sk_x',
    });
    const secrets = new FileSecretsAdapter({
      dir,
      allowed: ['app_core_db_password', 'valkey_password', 'stripe_key'],
      mode: 'production',
    });
    expect(await codeOf(secrets.getSecret('app_core_db_password'))).toBe('SECRET_TOO_SHORT');
    await expect(secrets.getSecret('valkey_password')).resolves.toBe(strong);
    await expect(secrets.getSecret('stripe_key')).resolves.toBe('sk_x');
  });

  it('a missing file is not found', async () => {
    const secrets = new FileSecretsAdapter({ dir: make({}), allowed: ['stripe_key'], mode: 'production' });
    expect(await codeOf(secrets.getSecret('stripe_key'))).toBe('NOT_FOUND');
  });

  it.skipIf(!posix)(
    'SECRET_MODE_INSECURE: a group-writable or world-readable file is refused; 0440 passes',
    async () => {
      for (const mode of [0o600, 0o640, 0o644, 0o444]) {
        const dir = make({ stripe_key: 'real-value' }, mode);
        const secrets = new FileSecretsAdapter({ dir, allowed: ['stripe_key'], mode: 'production' });
        expect(await codeOf(secrets.getSecret('stripe_key')), mode.toString(8)).toBe('SECRET_MODE_INSECURE');
      }
      const dir = make({ stripe_key: 'real-value' }, 0o440);
      await expect(
        new FileSecretsAdapter({ dir, allowed: ['stripe_key'], mode: 'production' }).getSecret('stripe_key'),
      ).resolves.toBe('real-value');
    },
  );

  it('SECRET_PATH_ESCAPE: a symlink that leaves the directory is not followed', async (ctx) => {
    const outside = make({ stolen: 'outside-value' });
    const dir = make({});
    try {
      symlinkSync(join(outside, 'stolen'), join(dir, 'stripe_key'));
    } catch {
      ctx.skip(); // symlink creation needs a privilege the Windows dev host usually lacks
      return;
    }
    const secrets = new FileSecretsAdapter({ dir, allowed: ['stripe_key'], mode: 'production' });
    expect(await codeOf(secrets.getSecret('stripe_key'))).toBe('SECRET_PATH_ESCAPE');
  });

  it('a symlink that stays inside the directory is followed (CONTROL for the escape)', async (ctx) => {
    const dir = make({ real_one: 'inside-value' });
    mkdirSync(join(dir, 'sub'));
    try {
      symlinkSync(join(dir, 'real_one'), join(dir, 'alias_one'));
    } catch {
      ctx.skip();
      return;
    }
    const secrets = new FileSecretsAdapter({ dir, allowed: ['alias_one'], mode: 'production' });
    await expect(secrets.getSecret('alias_one')).resolves.toBe('inside-value');
  });
});

describe('[R1 M-3] minimumSecretChars', () => {
  it.each([
    'app_core_db_password',
    'ops_api_server_db_password',
    'pg_admin_password',
    'valkey_password',
    'identity_email_pepper',
    'msg_recipient_hmac_key',
  ])('%s needs 32 characters', (name) => expect(minimumSecretChars(name)).toBe(32));
  it.each(['stripe_secret_key', 'jwt_es256_private_jwk', 'resend_webhook_secret', 'stripe_key'])(
    '%s carries no length rule here (a vendor format or a loader owns it)',
    (name) => expect(minimumSecretChars(name)).toBeUndefined(),
  );
});

describe('[ADR-S-T8-02] dev-test mode and the legacy wrapper keep the dev stack working', () => {
  it('dev_ values and any file mode are accepted; containment and the name charset still apply', async () => {
    const dir = make({ db_password: 'dev_password\n' }, 0o644);
    for (const secrets of [
      new FileSecretsAdapter({ dir, mode: 'dev-test' }),
      new DevFileSecretsAdapter(dir),
    ]) {
      await expect(secrets.getSecret('db_password')).resolves.toBe('dev_password');
      expect(await codeOf(secrets.getSecret('../db_password'))).toBe('NOT_FOUND');
      expect(await codeOf(secrets.getSecret('missing'))).toBe('NOT_FOUND');
    }
  });

  it('an empty file is not found in dev-test (unchanged behaviour)', async () => {
    const dir = make({ empty: '' });
    expect(await codeOf(new DevFileSecretsAdapter(dir).getSecret('empty'))).toBe('NOT_FOUND');
  });
});
