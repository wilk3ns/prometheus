import { ConfigError } from '@prometheus/config';
import { SecretAccessError, SecretsLocationUnavailableError } from '@prometheus/infra-adapters/file-secrets';
import { SecretNotFoundError } from '@prometheus/infra-ports';
import { HttpBindError, HttpTlsInvalidError } from '@prometheus/serve';
import { describe, expect, it } from 'vitest';
import { describeBootFailure } from '../src/serve/entry.js';

/**
 * [ADR-S-T8-03] the boot failures of the core's entries: what each refusal becomes (one JSON line with codes, exit 2) and that anything else is a crash (1). The lifecycle itself (`/readyz`, the drain)
 * moved to `packages/serve` with its tests (ENG-T8 P5b-4a).
 */
describe('[ADR-S-T8-03] boot failures', () => {
  it('a configuration or secret-access refusal exits 2 with its codes; a missing secret exits 2; anything else is a crash (1)', () => {
    const cfg = describeBootFailure(
      'core',
      new ConfigError(['X: bad'], ['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN']),
    );
    expect(cfg.code).toBe(2);
    expect(cfg.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN'] });
    const access = describeBootFailure(
      'core',
      new SecretAccessError('SECRET_MODE_INSECURE', 'jwt_es256_private_jwk'),
    );
    expect(access.code).toBe(2);
    expect(access.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['SECRET_MODE_INSECURE'] });
    const missing = describeBootFailure('core', new SecretNotFoundError('stripe_secret_key'));
    expect(missing.code).toBe(2);
    expect(missing.line).toMatchObject({ codes: ['SECRET_MISSING'] });
    const vault = describeBootFailure('core', new SecretsLocationUnavailableError());
    expect(vault.code).toBe(2);
    expect(vault.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['SECRETS_KEY_VAULT_UNAVAILABLE'] });
    const tls = describeBootFailure('core', new HttpTlsInvalidError(['http_tls_cert_pem: expired']));
    expect(tls.code).toBe(2);
    expect(tls.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['HTTP_TLS_INVALID'] });
    const bind = describeBootFailure('core', new HttpBindError('HTTP_BIND_WILDCARD', 'HTTP_BIND_ADDRESS: x'));
    expect(bind.code).toBe(2);
    expect(bind.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['HTTP_BIND_WILDCARD'] });
    const crash = describeBootFailure('core', new Error('connect ECONNREFUSED'));
    expect(crash.code).toBe(1);
    expect(crash.line).toMatchObject({ event: 'BOOT_FAILED' });
  });
});
