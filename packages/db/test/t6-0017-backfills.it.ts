import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { adminUrl } from '../../../scripts/env.mjs';

/**
 * [T6-M-A1][TC-21 A-1][L-7] migration 0017 backfills BEFORE the constraints that need them. dbmate has no `--target`, so a scratch database
 * is brought to 0016 from a temp directory holding migrations 0001-0016 (L-7: `--migrations-dir` is the supported way), seeded with the
 * rows the backfills touch, then migrated with the full directory. CONTROL: the superseded literal `LEGACY_PRE_T6` violates
 * `^[A-Z_]{3,64}$` and aborts the same run with 23514.
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MIGRATIONS = `${ROOT}db/migrations`;
const COMPOSE = `${ROOT}deploy/compose/compose.yaml`;
const V0017 = '2026120800017';
const dirs: string[] = [];
const databases: string[] = [];

const dbmateBin = (): string => {
  const manifestPath = createRequire(`${ROOT}package.json`).resolve('dbmate/package.json');
  const bin =
    (JSON.parse(readFileSync(manifestPath, 'utf8')) as { bin: Record<string, string> }).bin['dbmate'] ?? '';
  return join(dirname(manifestPath), bin);
};
const dbmate = (db: string, dir: string, ...args: string[]) =>
  spawnSync(
    process.execPath,
    [dbmateBin(), '--url', adminUrl(db), '--migrations-dir', dir, '--no-dump-schema', ...args],
    {
      encoding: 'utf8',
    },
  );
const psql = (db: string, sql: string): string =>
  execFileSync(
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
      db,
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { encoding: 'utf8' },
  ).trim();

function tempMigrations(
  include: (name: string) => boolean,
  patch?: (name: string, text: string) => string,
): string {
  const dir = mkdtempSync(join(tmpdir(), 'prometheus-bf-'));
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql') && include(n))) {
    if (patch === undefined) copyFileSync(join(MIGRATIONS, f), join(dir, f));
    else writeFileSync(join(dir, f), patch(f, readFileSync(join(MIGRATIONS, f), 'utf8')));
  }
  return dir;
}

function scratchAt0016(name: string): string {
  databases.push(name);
  dbmate(name, MIGRATIONS, 'drop');
  const before = tempMigrations((n) => n < V0017);
  const up = dbmate(name, before, 'up');
  expect(up.status, up.stderr).toBe(0);
  const [item, app, closedApp, applicant] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [handed, cancelled, doc] = [randomUUID(), randomUUID(), randomUUID()];
  psql(
    name,
    `SET session_replication_role = replica;
     INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, updated_at)
       VALUES ('${handed}', '${applicant}', '${randomUUID()}', '${randomUUID()}', 'p', '${randomUUID()}', 's', 'HANDED_OVER', '2026-11-01 09:00:00+00'),
              ('${cancelled}', '${applicant}', '${randomUUID()}', '${randomUUID()}', 'p', '${randomUUID()}', 's', 'CANCELLED_INELIGIBLE', '2026-11-02 09:00:00+00');
     INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, status, updated_at)
       VALUES ('${item}', '${app}', '${randomUUID()}', 'SOME_CODE', 'WAIVED', '2026-10-01 08:00:00+00');
     INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac, telegram_chat_id)
       VALUES ('${applicant}', 'bf@example.test', '${'a'.repeat(64)}', '${'b'.repeat(64)}', 123456789);
     INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, purge_after)
       VALUES ('${doc}', '${applicant}', '${randomUUID()}', 'PASSPORT', 'doc/${doc}/q', 100, 'application/pdf', '${'c'.repeat(64)}', 'VALIDATED', '2027-01-01 10:00:00.437+00');
     INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status)
       VALUES ('${closedApp}', '${randomUUID()}', '${randomUUID()}', '${randomUUID()}', 'p', '${randomUUID()}', 's', 'SUBMITTED')`,
  );
  return `${item}|${handed}|${cancelled}|${applicant}|${doc}`;
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  for (const db of databases) dbmate(db, MIGRATIONS, 'drop');
});

describe('[T6-M-A1][A-1] 0017 backfills', () => {
  it('a database at 0016 with legacy rows migrates to 0017: waiver, handover/close stamps, telegram_linked_at and whole-second purge_after', () => {
    const seeded = scratchAt0016('prometheus_bf_it').split('|');
    const [item, handed, cancelled, applicant, doc] = seeded as [string, string, string, string, string];
    const up = dbmate('prometheus_bf_it', MIGRATIONS, 'up');
    expect(up.status, up.stderr + up.stdout).toBe(0);
    expect(
      psql(
        'prometheus_bf_it',
        `SELECT waiver_reason || '|' || (waived_at = updated_at) FROM apps.checklist_item WHERE id = '${item}'`,
      ),
    ).toBe('LEGACY_BACKFILL|true');
    expect(
      psql(
        'prometheus_bf_it',
        `SELECT (handed_over_at = updated_at) FROM apps.application WHERE id = '${handed}'`,
      ),
    ).toBe('t');
    expect(
      psql(
        'prometheus_bf_it',
        `SELECT (closed_at = updated_at) FROM apps.application WHERE id = '${cancelled}'`,
      ),
    ).toBe('t');
    expect(
      psql(
        'prometheus_bf_it',
        `SELECT telegram_linked_at IS NOT NULL FROM identity.applicant WHERE id = '${applicant}'`,
      ),
    ).toBe('t');
    expect(
      psql(
        'prometheus_bf_it',
        `SELECT to_char(purge_after AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') FROM vault.document WHERE id = '${doc}'`,
      ),
    ).toBe('2027-01-01 10:00:00.000');
  }, 240_000);

  it('CONTROL: the superseded backfill literal LEGACY_PRE_T6 violates ^[A-Z_]{3,64}$ and aborts the migration with 23514', () => {
    scratchAt0016('prometheus_bf_ctl_it');
    const patched = tempMigrations(
      () => true,
      (name, text) => (name.startsWith(V0017) ? text.replace("'LEGACY_BACKFILL'", "'LEGACY_PRE_T6'") : text),
    );
    const up = dbmate('prometheus_bf_ctl_it', patched, 'up');
    expect(up.status).not.toBe(0);
    expect(up.stderr + up.stdout).toMatch(/23514|violates check constraint/);
  }, 240_000);
});
