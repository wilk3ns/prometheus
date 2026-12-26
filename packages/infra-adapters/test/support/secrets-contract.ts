import { describe, expect, it } from 'vitest';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';

/** [ADR-S-T8-02] what every production secrets reader does, whatever holds the values. */
export function secretsContract(
  vendor: string,
  open: (held: Readonly<Record<string, string>>, allowed: readonly string[]) => SecretsPort,
): void {
  describe(`[ADR-S-T8-02] secrets contract: ${vendor}`, () => {
    const strong = 'x'.repeat(32);
    const failure = (port: SecretsPort, name: string): Promise<unknown> =>
      port.getSecret(name).then(
        () => 'NO_ERROR',
        (e: unknown) => e,
      );

    it('reads an allowed secret, without the final newline a file or a paste carries', async () => {
      const port = open({ resend_api_key: 're-value\n' }, ['resend_api_key']);
      expect(await port.getSecret('resend_api_key')).toBe('re-value');
    });

    it('refuses a name outside the allow-list even though the store holds it', async () => {
      const port = open({ valkey_password: strong, stripe_secret_key: 'sk' }, ['valkey_password']);
      expect(await port.getSecret('valkey_password')).toBe(strong);
      expect(await failure(port, 'stripe_secret_key')).toMatchObject({ code: 'SECRET_NOT_ALLOWED' });
    });

    it('a missing secret and a name outside the charset are not found', async () => {
      const port = open({}, ['resend_api_key', '../etc/passwd', 'a-b']);
      for (const name of ['resend_api_key', '../etc/passwd', 'a-b', 'UPPER', ''])
        expect(await failure(port, name), name).toBeInstanceOf(SecretNotFoundError);
    });

    it('refuses a placeholder and a short value of a secret that is the whole protection, and never echoes it', async () => {
      const port = open(
        { resend_api_key: 'changeme-now', valkey_password: 'short-word', smtp_password: 'short-word' },
        ['resend_api_key', 'valkey_password', 'smtp_password'],
      );
      const placeholder = await failure(port, 'resend_api_key');
      const short = await failure(port, 'valkey_password');
      expect(placeholder).toMatchObject({ code: 'SECRET_PLACEHOLDER' });
      expect(short).toMatchObject({ code: 'SECRET_TOO_SHORT' });
      expect(`${String(placeholder)}${String(short)}`).not.toMatch(/changeme-now|short-word/);
      expect(await port.getSecret('smtp_password'), 'CONTROL: no length rule for it').toBe('short-word');
    });
  });
}
