import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { openHarness, type Harness } from './support/core-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { testIds } from './support/ids.js';

/**
 * [T6-M-A4][F-17][architect M-A3b C1 carry] the retention clocks are RECOMPUTED, not only filled: an application that changes after the clock was
 * set (an abandoned one that is closed later, a decided one) moves the clock, its purge timers are re-armed under the new epoch, and a
 * handed-over applicant's clock is preserved (Stage 8: never cleared, never extended). Each row has its failing control.
 */
describe('[T6-M-A4][F-17] retention clock recompute', () => {
  let h: Harness;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    await h?.close();
  });
  const db = () => h.runtime.db;
  const store = () => new KyselyDocumentStore(db(), testIds());
  const sweep = async () => {
    const s = store();
    await s.startRetentionClocks(100_000);
    await s.startUndecidedClocks(100_000, new Date());
    await s.recomputeClocks(100_000, new Date());
  };

  /** An applicant (the SQL kit: no FK checks) with one document aged `docAgo`. */
  const applicant = (docAgo = '400 days') => {
    const applicantId = randomUUID();
    const docId = randomUUID();
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at, created_at)
         VALUES ('${docId}', '${applicantId}', '${docId}', 'PASSPORT', 'doc/${docId}/q', 100, 'application/pdf', '${docId.replaceAll('-', '').padEnd(64, '0')}', 'VALIDATED', 'doc/${docId}/c', '{}', now(), now() - interval '${docAgo}')`,
    );
    return { applicantId, docId };
  };
  const application = (
    applicantId: string,
    o: {
      status: string;
      closedAgo?: string;
      deadlineAgo?: string;
      decided?: { outcome: string; ago: string };
    },
  ): string => {
    const id = randomUUID();
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, closed_at, official_deadline_at, decision_outcome, decided_at, priced_profile_version, priced_at, handed_over_at)
         VALUES ('${id}', '${applicantId}', '${id}', '${id}', 'p', '${id}', 's', '${o.status}',
                 ${o.closedAgo === undefined ? 'NULL' : `date_trunc('second', now() - interval '${o.closedAgo}')`},
                 ${o.deadlineAgo === undefined ? 'NULL' : `now() - interval '${o.deadlineAgo}'`},
                 ${o.decided === undefined ? 'NULL' : `'${o.decided.outcome}'`},
                 ${o.decided === undefined ? 'NULL' : `date_trunc('second', now() - interval '${o.decided.ago}')`}, 1, now(),
                 ${o.status === 'HANDED_OVER' ? 'now()' : 'NULL'})`,
    );
    return id;
  };
  const clockOf = (docId: string): string =>
    adminSql(
      `SELECT coalesce(extract(epoch FROM purge_after)::bigint::text, 'NULL') FROM vault.document WHERE id = '${docId}'`,
    );
  const epochAt = (sqlExpr: string): string => adminSql(`SELECT extract(epoch FROM ${sqlExpr})::bigint`);
  const liveTimers = (docId: string): string[] =>
    adminSql(
      `SELECT coalesce(string_agg(kind || ':' || (payload_json ->> 'purge_after_epoch'), ',' ORDER BY kind), '') FROM apps.due_timer WHERE target_id = '${docId}' AND fired_at IS NULL AND cancelled_at IS NULL`,
    )
      .split(',')
      .filter((x) => x !== '');

  it('[abandoned-then-closed] an abandoned application sets window + 270 d; when it is CLOSED later the sweep recomputes closed_at + 90 d and re-arms both timers under the new epoch (control: the pre-fix fill-only sweep kept the old clock)', async () => {
    const { applicantId, docId } = applicant('400 days');
    const appId = application(applicantId, { status: 'COLLECTING_DOCS', deadlineAgo: '300 days' });
    await sweep();
    const abandoned = clockOf(docId);
    expect(abandoned).toBe(
      epochAt(
        `date_trunc('second', (SELECT official_deadline_at FROM apps.application WHERE id = '${appId}') + interval '270 days')`,
      ),
    );
    expect(liveTimers(docId)).toEqual([
      `VAULT_PURGE_DUE:${abandoned}`,
      `VAULT_PURGE_WARNING_7D:${abandoned}`,
    ]);

    // the application is closed now (a swap, a cancellation): every application is closed unanswered
    adminSql(
      `UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', closed_at = date_trunc('second', now() - interval '1 day'), updated_at = now() WHERE id = '${appId}'`,
    );
    await sweep();
    const closed = clockOf(docId);
    expect(closed).toBe(
      epochAt(`(SELECT closed_at + interval '90 days' FROM apps.application WHERE id = '${appId}')`),
    );
    expect(closed).not.toBe(abandoned);
    // the new pair is live under the new epoch; the old pair is cancelled (a stale fire would be a no-op anyway)
    expect(liveTimers(docId)).toEqual([`VAULT_PURGE_DUE:${closed}`, `VAULT_PURGE_WARNING_7D:${closed}`]);
    // idempotent: a second sweep changes nothing
    await sweep();
    expect(clockOf(docId)).toBe(closed);
    expect(liveTimers(docId)).toEqual([`VAULT_PURGE_DUE:${closed}`, `VAULT_PURGE_WARNING_7D:${closed}`]);
  });

  it('[decided] a decided applicant whose stored clock is stale is moved to last decision + 180 d (ACCEPTED); an applicant whose application did not change lately is not rescanned (control: the clock stays)', async () => {
    const { applicantId, docId } = applicant('100 days');
    const decidedApp = application(applicantId, {
      status: 'DECISION_RECEIVED',
      decided: { outcome: 'ACCEPTED', ago: '10 days' },
    });
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() + interval '5 days') WHERE id = '${docId}'`,
    );
    await sweep();
    expect(clockOf(docId)).toBe(
      epochAt(`(SELECT decided_at + interval '180 days' FROM apps.application WHERE id = '${decidedApp}')`),
    );

    // CONTROL: the same stale clock, but the application was last touched long ago: outside the recompute window, nothing moves
    const quiet = applicant('100 days');
    const quietApp = application(quiet.applicantId, {
      status: 'DECISION_RECEIVED',
      decided: { outcome: 'ACCEPTED', ago: '10 days' },
    });
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() + interval '5 days') WHERE id = '${quiet.docId}'`,
    );
    adminSql(
      `SET session_replication_role = replica; UPDATE apps.application SET updated_at = now() - interval '3 days' WHERE id = '${quietApp}'`,
    );
    const stale = clockOf(quiet.docId);
    await sweep();
    expect(clockOf(quiet.docId)).toBe(stale);
  });

  it('[Stage 8] a HANDED_OVER application preserves the clock: it is never recomputed, cleared or extended (control: the same applicant without a handed-over application IS recomputed)', async () => {
    const handed = applicant('100 days');
    application(handed.applicantId, { status: 'HANDED_OVER', closedAgo: '20 days' });
    application(handed.applicantId, {
      status: 'DECISION_RECEIVED',
      decided: { outcome: 'ACCEPTED', ago: '10 days' },
    });
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() + interval '5 days') WHERE id = '${handed.docId}'`,
    );
    const preserved = clockOf(handed.docId);

    const plain = applicant('100 days');
    application(plain.applicantId, { status: 'CANCELLED_INELIGIBLE', closedAgo: '20 days' });
    application(plain.applicantId, {
      status: 'DECISION_RECEIVED',
      decided: { outcome: 'ACCEPTED', ago: '10 days' },
    });
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() + interval '5 days') WHERE id = '${plain.docId}'`,
    );
    const before = clockOf(plain.docId);

    await sweep();
    expect(clockOf(handed.docId)).toBe(preserved);
    expect(clockOf(plain.docId)).not.toBe(before);
  });

  it('[architect M-A4 C1 M-1] an applicant whose application was HANDED_OVER after a final answer gets the DECIDED clock when the document has none (FILL); an existing clock is never moved; a handed-over application WITHOUT a decision gets none (controls)', async () => {
    const fresh = applicant('100 days');
    const decidedAt = application(fresh.applicantId, {
      status: 'HANDED_OVER',
      decided: { outcome: 'ACCEPTED', ago: '10 days' },
    });
    expect(clockOf(fresh.docId)).toBe('NULL');
    await sweep();
    expect(clockOf(fresh.docId)).toBe(
      epochAt(`(SELECT decided_at + interval '180 days' FROM apps.application WHERE id = '${decidedAt}')`),
    );

    // an existing clock stays: the fill never moves one and the recompute skips a handed-over applicant
    const kept = applicant('100 days');
    application(kept.applicantId, {
      status: 'HANDED_OVER',
      decided: { outcome: 'REJECTED', ago: '10 days' },
    });
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() + interval '5 days') WHERE id = '${kept.docId}'`,
    );
    const preserved = clockOf(kept.docId);
    await sweep();
    await sweep();
    expect(clockOf(kept.docId)).toBe(preserved);

    // CONTROL: handed over with no decision: still no clock (nothing says when the answer came)
    const undecided = applicant('100 days');
    application(undecided.applicantId, { status: 'HANDED_OVER', closedAgo: '20 days' });
    await sweep();
    expect(clockOf(undecided.docId)).toBe('NULL');
  });

  it('[architect M-A4 C1 L-3] recomputeClocks reports the tick (moved, batch, wrapped) that the composition logs as VAULT_RECOMPUTE_TICK: a full batch has NOT wrapped, a short one has', async () => {
    for (let i = 0; i < 2; i += 1) {
      const a = applicant('100 days');
      application(a.applicantId, { status: 'COLLECTING_DOCS', deadlineAgo: '-30 days' });
      adminSql(
        `UPDATE vault.document SET purge_after = date_trunc('second', now() + interval '30 days') WHERE id = '${a.docId}'`,
      );
    }
    const walker = store();
    expect(await walker.recomputeClocks(1, new Date())).toMatchObject({ batch: 1, wrapped: false });
    const all = await store().recomputeClocks(100_000, new Date());
    expect(all.wrapped).toBe(true);
    expect(all.batch).toBeGreaterThanOrEqual(2);
  });

  it('[F-17] the purge DELETEs spare an applicant whose live application appears between the clear pass and the delete (liveApplicationExists in both)', async () => {
    const { applicantId, docId } = applicant('200 days');
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '3 hours') WHERE id = '${docId}'`,
    );
    application(applicantId, { status: 'COLLECTING_DOCS', deadlineAgo: '-30 days' }); // a purchase made after the last clear pass
    const epoch = Number(clockOf(docId));
    expect(await store().purgeDue(docId, epoch)).toBe('STALE');
    expect(await store().purgeOverdue(1000)).not.toContain(docId);
    expect(adminSql(`SELECT count(*) FROM vault.document WHERE id = '${docId}'`)).toBe('1');
    // CONTROL: without the live application the same overdue clock is purged
    const gone = applicant('200 days');
    application(gone.applicantId, { status: 'CANCELLED_INELIGIBLE', closedAgo: '150 days' });
    adminSql(
      `UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '3 hours') WHERE id = '${gone.docId}'`,
    );
    expect(await store().purgeOverdue(1000)).toContain(gone.docId);
  });

  it('[recompute] the walk is a cursor that wraps: with a batch of ONE every candidate is reached in turn (a no-op applicant never starves the one behind it); the fill passes are untouched by it', async () => {
    const { applicantId, docId } = applicant('400 days');
    const appId = application(applicantId, { status: 'COLLECTING_DOCS', deadlineAgo: '300 days' });
    await store().startUndecidedClocks(100_000, new Date());
    const abandoned = clockOf(docId);
    adminSql(
      `UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', closed_at = date_trunc('second', now() - interval '1 day'), updated_at = now() WHERE id = '${appId}'`,
    );
    const walker = store(); // a fresh cursor
    let calls = 0;
    while (clockOf(docId) === abandoned && calls < 5_000) {
      await walker.recomputeClocks(1, new Date());
      calls += 1;
    }
    expect(clockOf(docId)).not.toBe(abandoned);
    expect(calls).toBeLessThan(5_000);
    // CONTROL: an applicant whose application did not change lately is never moved, however often the walk passes it
    const quiet = applicant('400 days');
    const quietApp = application(quiet.applicantId, { status: 'COLLECTING_DOCS', deadlineAgo: '300 days' });
    await store().startUndecidedClocks(100_000, new Date());
    const kept = clockOf(quiet.docId);
    adminSql(
      `SET session_replication_role = replica; UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', closed_at = date_trunc('second', now() - interval '1 day'), updated_at = now() - interval '3 days' WHERE id = '${quietApp}'`,
    );
    for (let i = 0; i < 3; i += 1) await store().recomputeClocks(100_000, new Date());
    expect(clockOf(quiet.docId)).toBe(kept);
  });
});
