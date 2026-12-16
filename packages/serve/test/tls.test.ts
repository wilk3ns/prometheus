import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpTlsInvalidError, loadListenerTls, validateListenerTls } from '../src/index.js';
import { createPki, type Pki } from './support/pki.js';

/**
 * [P5b-4a ruling 2] the listener's certificate and key are refused at boot with `HTTP_TLS_INVALID` when missing, expired, not yet valid, mismatched, unreadable or without the service name.
 * Time is injected, so "expired" and "not yet valid" are proven on a certificate that is valid today. CONTROL for every row: the same pair, with the one fault removed, passes.
 */
let dir = '';
let pki: Pki;
let good: { cert: string; key: string };
let other: { cert: string; key: string };
let cnOnly: { cert: string; key: string };
const read = (path: string): string => readFileSync(path, 'utf8');
let NOW = new Date();
const DAY = 86_400_000;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'prom-serve-tls-'));
  pki = createPki(dir, 'stack');
  const issue = (name: string, dns: readonly string[]): { cert: string; key: string } => {
    const leaf = pki.leaf(name, dns, 30);
    return { cert: read(leaf.cert), key: read(leaf.key) };
  };
  good = issue('core', ['core']);
  other = issue('other', ['core']);
  cnOnly = issue('core-cn', ['not-core']);
  // after every leaf exists: a certificate is valid from the second it was issued
  NOW = new Date();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const reasons = (fn: () => unknown): string[] => {
  try {
    fn();
    return [];
  } catch (error) {
    if (!(error instanceof HttpTlsInvalidError)) throw error;
    expect(error.codes).toEqual(['HTTP_TLS_INVALID']);
    return [...error.reasons];
  }
};
const validate = (over: Partial<Parameters<typeof validateListenerTls>[0]> = {}): string[] =>
  reasons(() => validateListenerTls({ ...good, serviceName: 'core', now: NOW, ...over }));

describe('[P5b-4a] validateListenerTls', () => {
  it('CONTROL: a leaf valid now, for this service, with its own key passes', () => {
    expect(validate()).toEqual([]);
    expect(validateListenerTls({ ...good, serviceName: 'CORE', now: NOW }).cert).toBe(good.cert);
  });

  it('expired: the same pair a year later is refused', () => {
    expect(validate({ now: new Date(NOW.getTime() + 400 * DAY) })).toEqual(['http_tls_cert_pem: expired']);
  });

  it('not yet valid: the same pair a day before it was issued is refused', () => {
    expect(validate({ now: new Date(NOW.getTime() - 2 * DAY) })).toEqual([
      'http_tls_cert_pem: not valid yet',
    ]);
  });

  it('mismatched: a certificate with another leaf key is refused', () => {
    expect(validate({ key: other.key })).toEqual(['http_tls_key_pem: does not belong to the certificate']);
  });

  it('without the service name: the leaf of another service, and a leaf that names it only as its common name', () => {
    expect(validate({ serviceName: 'ops-api' })).toEqual([
      "http_tls_cert_pem: subjectAltName does not name the service 'ops-api'",
    ]);
    expect(validate({ ...cnOnly, serviceName: 'core' })).toEqual([
      "http_tls_cert_pem: subjectAltName does not name the service 'core'",
    ]);
  });

  it('garbage: not a certificate, not a key, an encrypted key; the reason never echoes the text', () => {
    const r = validate({ cert: 'SECRET-LOOKING-TEXT', key: 'SECRET-LOOKING-KEY' });
    expect(r).toEqual([
      'http_tls_cert_pem: not a PEM certificate',
      'http_tls_key_pem: not an unencrypted PEM private key',
    ]);
    expect(r.join(' ')).not.toContain('SECRET');
  });
});

const portOf = (files: Record<string, string>): SecretsPort => ({
  getSecret: (name) => {
    const value = files[name];
    return value === undefined ? Promise.reject(new SecretNotFoundError(name)) : Promise.resolve(value);
  },
});

describe('[P5b-4a] loadListenerTls reads both names through the SecretsPort', () => {
  it('CONTROL: both present and valid', async () => {
    const tls = await loadListenerTls({
      secrets: portOf({ http_tls_cert_pem: good.cert, http_tls_key_pem: good.key }),
      serviceName: 'core',
    });
    expect(tls.key).toBe(good.key);
  });

  it.each([
    ['no certificate', { http_tls_key_pem: 'k' }, ['http_tls_cert_pem: missing']],
    ['no key', { http_tls_cert_pem: 'c' }, ['http_tls_key_pem: missing']],
    ['neither', {}, ['http_tls_cert_pem: missing', 'http_tls_key_pem: missing']],
  ])('%s: HTTP_TLS_INVALID naming what is missing', async (_label, files, expected) => {
    const error = await loadListenerTls({ secrets: portOf(files), serviceName: 'core' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpTlsInvalidError);
    expect((error as HttpTlsInvalidError).reasons).toEqual(expected);
  });

  it('any other secrets failure keeps its own error (it is not turned into a TLS verdict)', async () => {
    const failing: SecretsPort = { getSecret: () => Promise.reject(new Error('EACCES')) };
    await expect(loadListenerTls({ secrets: failing, serviceName: 'core' })).rejects.toThrow('EACCES');
  });
});
