import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { testIds } from './support/ids.js';
import { retentionPurgeAfter } from '../src/modules/apps/domain/retention.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1][TC-21 A-2][H-01] migration 0017's `chk_document_purge_after_whole_second` lands in M-A1, so the only writer of the clock
 * (WF-21 `startRetentionClocks` over the pure `retentionPurgeAfter`) must already write whole seconds: an application decided at
 * `...:00.437Z` or `...:00.999Z` stores the FLOOR second and the sweep raises no 23514. CONTROL: a fractional value written without the
 * rounding is refused by the CHECK (the rounding is what keeps the sweep alive).
 */
describe('[T6-M-A1][A-2] purge clock in whole seconds', () => {
  let h: Harness;
  const ids = [randomUUID(), randomUUID()];
  const sha = (s: string): string => s.replaceAll('-', '').padEnd(64, '0');

  beforeAll(async () => {
    h = await openHarness();
    await new KyselyDocumentStore(h.runtime.db, testIds()).startRetentionClocks(100_000); // drain other applicants' clocks
  });
  afterAll(async () => {
    adminSql(
      `SET session_replication_role = replica; DELETE FROM vault.document WHERE applicant_id IN (${ids.map((i) => `'${i}'`).join(',')}); DELETE FROM apps.application WHERE applicant_id IN (${ids.map((i) => `'${i}'`).join(',')})`,
    );
    await h?.close();
  });

  const seed = (id: string, decidedAt: string): void => {
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, decision_outcome, decided_at, priced_profile_version, priced_at)
         VALUES ('${id}', '${id}', '${id}', '${id}', 'p', '${id}', 's', 'DECISION_RECEIVED', 'REJECTED', '${decidedAt}', 1, now());
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at)
         VALUES ('${id}', '${id}', '${id}', 'PASSPORT', 'doc/${id}/q', 100, 'application/pdf', '${sha(id)}', 'VALIDATED', 'doc/${id}/c', '{}', now())`,
    );
  };
  const stored = (id: string): string =>
    adminSql(
      `SELECT to_char(purge_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') FROM vault.document WHERE id = '${id}'`,
    );

  it('decisions at .437 and .999 store the floor second (90 days after), with no 23514', async () => {
    seed(ids[0] as string, '2026-03-01T10:00:00.437Z');
    seed(ids[1] as string, '2026-03-01T10:00:00.999Z');
    expect(await new KyselyDocumentStore(h.runtime.db, testIds()).startRetentionClocks(100_000)).toBe(2);
    expect(stored(ids[0] as string)).toBe('2026-05-30T10:00:00.000');
    expect(stored(ids[1] as string)).toBe('2026-05-30T10:00:00.000');
  });

  it('the API value (the pure function Stage 6 reports) equals the stored value', () => {
    const decided = new Date('2026-03-01T10:00:00.999Z');
    expect(
      retentionPurgeAfter([
        { status: 'DECISION_RECEIVED', decisionOutcome: 'REJECTED', decidedAt: decided },
      ])?.toISOString(),
    ).toBe('2026-05-30T10:00:00.000Z');
  });

  it('CONTROL: a fractional purge_after written without the rounding is refused by the CHECK (23514)', () => {
    expect(() =>
      adminSql(`UPDATE vault.document SET purge_after = '2027-01-01 10:00:00.437+00' WHERE id = '${ids[0]}'`),
    ).toThrow(/chk_document_purge_after_whole_second/);
  });
});
