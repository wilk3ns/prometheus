import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [T6-G2][TC-18 5 / 18a R-C] the 0016 rollback preflight lives in `scripts/db-rollback-preflights.mjs` (never in a migration):
 * `db rollback` refuses to reverse 0016 while an older compiler version of a (composite_key, wiki_versions_hash) pair is still
 * referenced by an application; the raw `dbmate rollback` does not and fails with SQLSTATE 23505 (the control).
 */
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DB = 'prometheus_pf_it';
const COMPOSE = `${ROOT}deploy/compose/compose.yaml`;
const V0016 = '2026120700016';

import { adminUrl } from '../../../scripts/env.mjs';

const env = { ...process.env, PG_DATABASE: DB };
const db = (...args: string[]) =>
  spawnSync(process.execPath, [`${ROOT}scripts/db.mjs`, ...args], { env, encoding: 'utf8' });

function psql(sql: string): string {
  return execFileSync(
    'docker',
    [
      'compose',
      '-f',
      COMPOSE,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      process.env['PG_ADMIN_USER'] ?? 'postgres',
      '-d',
      DB,
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { encoding: 'utf8' },
  ).trim();
}

function seedDuplicatePair(): void {
  const spec = randomUUID();
  const rule = randomUUID();
  const old = randomUUID();
  const fresh = randomUUID();
  const hash = 'a'.repeat(64);
  psql(`SET session_replication_role = replica;
    INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, payload_json, compiler_version)
      VALUES ('${old}', 'K', '${spec}', '${rule}', '{}', '${hash}', '{}', 5), ('${fresh}', 'K', '${spec}', '${rule}', '{}', '${hash}', '{}', 6);
    INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, compiled_blueprint_id)
      VALUES ('${randomUUID()}', '${randomUUID()}', '${randomUUID()}', '${randomUUID()}', 'p', '${spec}', '2027', '${old}')`);
}

describe('[T6-G2][F-23] 0016 rollback preflight', () => {
  it('(a) refuses to roll back 0016 over a referenced older compiler version, and 0016 stays applied; (b) the raw dbmate rollback fails 23505', () => {
    expect(db('reset').status).toBe(0);
    expect(psql('SELECT max(version) FROM public.schema_migrations')).toBe(V0016); // 0016 is the latest migration of M-0
    seedDuplicatePair();
    const refused = db('rollback');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('ROLLBACK_PREFLIGHT_0016_DUPLICATE_BLUEPRINT_KEY');
    expect(refused.stderr).toMatch(/1 \(composite_key, wiki_versions_hash\) group\(s\)/);
    expect(refused.stderr).not.toContain("'K'"); // counts only: a composite key encodes citizenship and diploma
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0016}'`)).toBe('1');
    // control: the raw dbmate rollback has no preflight and fails on the restored unique key
    expect(rawRollback()).toContain('23505');
    expect(psql(`SELECT count(*) FROM public.schema_migrations WHERE version = '${V0016}'`)).toBe('1');
  }, 180_000);

  it('(c) a clean database passes the check, and verify (up -> down -> up) still goes through the guarded rollback', () => {
    expect(db('reset').status).toBe(0);
    expect(db('rollback-check', '--version', V0016).status).toBe(0);
    const verify = db('verify');
    expect(verify.stderr + verify.stdout).toContain('db:verify OK');
  }, 600_000);

  it('(d) migrations 0001-0016 are byte-frozen (sha256 pinned at master 2bef0bd)', () => {
    const dir = `${ROOT}db/migrations`;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql') && f < '20261208')
      .sort();
    const digest = createHash('sha256');
    const lf = (text: string): string => text.split('\r\n').join('\n');
    for (const f of files)
      digest.update(
        `${f}\n${createHash('sha256')
          .update(lf(readFileSync(`${dir}/${f}`, 'utf8')))
          .digest('hex')}\n`,
      );
    expect(files).toHaveLength(16);
    expect(digest.digest('hex')).toBe(FROZEN_0001_0016);
  });
});

/** One raw `dbmate rollback`, bypassing the preflight (the control). */
function rawRollback(): string {
  const manifestPath = createRequire(`${ROOT}package.json`).resolve('dbmate/package.json');
  const bin =
    (JSON.parse(readFileSync(manifestPath, 'utf8')) as { bin: Record<string, string> }).bin['dbmate'] ?? '';
  const res = spawnSync(
    process.execPath,
    [
      join(dirname(manifestPath), bin),
      '--url',
      adminUrl(DB),
      '--migrations-dir',
      `${ROOT}db/migrations`,
      '--no-dump-schema',
      'rollback',
    ],
    { encoding: 'utf8' },
  );
  return res.stderr + res.stdout;
}

// sha256 over each file name and the sha256 of its LF-normalised content, for 0001-0016 at master 2bef0bd: a mismatch means a shipped migration was edited
const FROZEN_0001_0016 = 'd7a4c9af70c62c3afa389b47278b54f6e21077f6ea1826214384186c67ced86a';
