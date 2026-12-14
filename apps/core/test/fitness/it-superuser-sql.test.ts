import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertAdminSqlTarget, superuserUrl } from '@prometheus/db/testing';

/**
 * [T6-M-C3][IT-speed] a test reaches the database as superuser through the direct `pg` connection of `adminSql` / `adminSqlOn`, never through a `docker compose exec ... psql`
 * round trip (~2.5 s each; the full integration run was 4.3 h). The migration down/rollback ITs are exempt: they drive `dbmate` against their own scratch database and
 * keep one psql path on purpose (the down guards are proven against the real container tooling).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const EXEMPT = new Set([
  'apps/core/test/t6-mc2a-down.it.ts',
  'apps/core/test/t6-mc2b-down.it.ts',
  'apps/core/test/t6-mc3-down.it.ts',
  'apps/core/test/t6-mc3-p4-down.it.ts',
  'apps/core/test/t7-m01-down.it.ts',
  'apps/core/test/t7-m02-down.it.ts',
  'apps/core/test/t7-mp-down.it.ts',
  'apps/core/test/t7-mq-down.it.ts',
  'apps/core/test/t7-mr-campaign-down.it.ts',
  'apps/core/test/rollback-preflight.it.ts',
]);

/** True when the text runs `psql` or `compose ... exec ... postgres` (the exec into any OTHER service is not a database path). */
export function usesComposePsql(text: string): boolean {
  return /['"`]psql['"`]/.test(text) || /['"`]exec['"`][^;]{0,160}?['"`]postgres['"`]/.test(text);
}

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'fixtures') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) testFiles(full, out);
    else if (/\.ts$/.test(name) && full.split(sep).includes('test')) out.push(full);
  }
  return out;
}

const posix = (path: string): string => relative(ROOT, path).split(sep).join('/');
const files = ['apps', 'packages'].flatMap((d) => testFiles(join(ROOT, d)));

describe('[T6-M-C3][IT-speed] superuser test SQL is a direct pg connection', () => {
  it('no test file outside the exempt down/rollback ITs runs psql through docker compose exec', () => {
    expect(files.length).toBeGreaterThan(100);
    const offenders = files
      .filter((f) => !EXEMPT.has(posix(f)) && posix(f) !== 'apps/core/test/fitness/it-superuser-sql.test.ts')
      .filter((f) => usesComposePsql(readFileSync(f, 'utf8')))
      .map(posix);
    expect(offenders).toEqual([]);
  });

  it('CONTROL: the scanner flags the old helper shape, and every exempt file still has it (a stale exemption fails)', () => {
    const old = `execFileSync('docker', ['compose', '-f', COMPOSE, 'exec', '-T', 'postgres', 'psql', '-U', 'postgres'])`;
    expect(usesComposePsql(old)).toBe(true);
    expect(usesComposePsql(`execFileSync('docker', [...COMPOSE, 'exec', '-T', 'doc-sandbox', 'sh'])`)).toBe(
      false,
    );
    for (const exempt of EXEMPT)
      expect(usesComposePsql(readFileSync(join(ROOT, exempt), 'utf8')), exempt).toBe(true);
  });

  it('the direct helper is fail-closed: production, a remote host and a non-_it database are refused', () => {
    expect(() => superuserUrl('x_it', { NODE_ENV: 'production' })).toThrow(/NODE_ENV=production/);
    expect(() => assertAdminSqlTarget('db.internal.example', 'x_it')).toThrow(/local container/);
    expect(() => assertAdminSqlTarget('localhost', 'prometheus')).toThrow(/_it/);
    expect(() => assertAdminSqlTarget('localhost', 'x_it')).not.toThrow();
    expect(
      new URL(superuserUrl('y_it', { IT_SUPERUSER_DATABASE_URL: 'postgres://u:p@localhost:5432/other' }))
        .pathname,
    ).toBe('/y_it');
  });
});
