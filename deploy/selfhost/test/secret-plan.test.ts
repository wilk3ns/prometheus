import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CERTIFICATES,
  EXTERNAL_NAMES,
  ROTATABLE_NAMES,
  assertAction,
  assertValue,
  carriersOf,
  servicesToRecreate,
} from '../cli/secret-plan.js';
import { LAYOUT, REPO_ROOT } from '../cli/layout.js';

const volumesOf = (name: string, mode: 'rehearsal' | 'live' = 'rehearsal'): string[] =>
  carriersOf(name, mode).map((c) => c.volume);

describe('[T8-P7][C266] which files a secret change writes', () => {
  it('every carrier is a secret volume of the service table', () => {
    for (const name of [...ROTATABLE_NAMES, ...EXTERNAL_NAMES]) {
      if (name === CERTIFICATES) continue;
      for (const volume of volumesOf(name, 'live')) expect(LAYOUT.owners).toHaveProperty(volume);
    }
  });

  it('names the copies of the curator and recreates every reader', () => {
    expect(volumesOf('valkey_password')).toEqual([
      'secrets_valkey',
      'secrets_valkey',
      'secrets_core',
      'secrets_ops_api',
      'secrets_curator',
    ]);
    expect(volumesOf('openai_api_key', 'live')).toEqual(['secrets_core', 'secrets_curator']);
    expect(volumesOf('openai_api_key')).toEqual(['secrets_core']);
    expect(volumesOf('stripe_ops_read_key')).toEqual(['secrets_ops_api']);
    expect(servicesToRecreate('valkey_password', carriersOf('valkey_password', 'rehearsal')).sort()).toEqual([
      'core',
      'curator',
      'ops-api',
      'valkey',
    ]);
    expect(servicesToRecreate('pg_admin_password', carriersOf('pg_admin_password', 'rehearsal'))).toEqual([
      'migrate',
    ]);
    expect(servicesToRecreate(CERTIFICATES, [])).toEqual(
      expect.arrayContaining(['postgres', 'valkey', 'minio', 'edge']),
    );
  });

  it('the values it sets are exactly the external names of the production secret set', () => {
    const source = readFileSync(join(REPO_ROOT, 'apps/core/src/composition/prod-secret-set.ts'), 'utf8');
    const block = /const EXTERNAL[^\n]*\{\n([\s\S]*?)\n\};/.exec(source)?.[1] ?? '';
    const names = [...block.matchAll(/^ {2}([a-z0-9_]+):/gm)].map((m) => m[1]);
    expect([...EXTERNAL_NAMES].sort()).toEqual(names.sort());
  });

  it('refuses the wrong verb, an unknown name and a value the service would refuse, without repeating it', () => {
    expect(() => assertAction('rotate', 'resend_api_key')).toThrow('not drawn by the program');
    expect(() => assertAction('set', 'valkey_password')).toThrow('not a value from outside');
    expect(() => carriersOf('nonsense', 'live')).toThrow('no secret called nonsense');
    for (const value of ['', 'two words', 'changeme'])
      expect(() => assertValue('resend_api_key', value)).toThrow(/The value for/);
    expect(() => assertValue('stripe_ops_read_key', ['sk', 'live', 'z'.repeat(24)].join('_'))).toThrow(
      'restricted',
    );
    try {
      assertValue('resend_api_key', 'has space in it');
    } catch (error) {
      expect((error as Error).message).not.toContain('has space in it');
    }
  });
});
