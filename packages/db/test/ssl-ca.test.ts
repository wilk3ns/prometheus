import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sslOptionFor } from '../src/factory.js';

/** [ADR-S-T8-05][F-13] the pg pool verifies the server against the stack CA and the name it dialled. */
describe('sslOptionFor with a CA', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prom-pgca-'));
  const ca = join(dir, 'ca.pem');
  writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');

  it('verify-full + CA + host gives ca, rejectUnauthorized and servername', () => {
    expect(sslOptionFor('verify-full', { caPath: ca, host: 'postgres' })).toEqual({
      rejectUnauthorized: true,
      ca: Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'),
      servername: 'postgres',
    });
  });

  it('keeps the one-argument shape of the earlier tranches', () => {
    expect(sslOptionFor('verify-full')).toEqual({ rejectUnauthorized: true });
    expect(sslOptionFor('require')).toEqual({ rejectUnauthorized: false });
    expect(sslOptionFor('disable')).toBe(false);
  });

  it('a CA with any weaker mode is refused (it would be silently unused)', () => {
    for (const mode of ['disable', 'require', undefined] as const)
      expect(() => sslOptionFor(mode, { caPath: ca })).toThrow(RangeError);
  });

  it('an unreadable CA file fails loudly', () => {
    expect(() => sslOptionFor('verify-full', { caPath: join(dir, 'missing.pem') })).toThrow();
  });
});
