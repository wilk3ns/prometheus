import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, pgErrorCode, type Database } from '@prometheus/db';
import { adminSql, itConnection } from '@prometheus/db/testing';
import {
  KyselySweepWatermark,
  SWEEP_KEYS,
  SweepNoProgressError,
  SweepNotSeededError,
} from '../src/modules/ops/index.js';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { asMigrator } from './support/migrator-sql.js';
import { testIds } from './support/ids.js';

/**
 * [T6 M-C2a][reviewer M-4 / architect C2a-2, M-C2 C2 section 4][guardrails: GDPR storage limitation (a retention clock that never moves), WF-21] the
 * recompute sweep walks a PASS that may span several runs: the keyset cursor and the pass start live in the row, the watermark moves only when a pass
 * completes, and the database refuses a run that stood still. The instants travel as TEXT: a JS Date has millisecond precision and `updated_at` has
 * microseconds, so a Date cursor re-admitted the same tie group on every batch (the stall). Every control that must FAIL names its error.
 */
const KEY = SWEEP_KEYS.VAULT_RETENTION_RECOMPUTE;

describe('[T6-M-C2a][M-4] the resumable recompute pass', () => {
  let db: Database;
  const watermarks = (): KyselySweepWatermark => new KyselySweepWatermark(db);
  const store = (maxBatches: number): KyselyDocumentStore =>
    new KyselyDocumentStore(db, testIds(), watermarks(), { recomputeMaxBatches: maxBatches });

  beforeAll(async () => {
    db = await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 3 });
  });
  afterAll(async () => {
    await db?.destroy();
  });

  /** The row of the sweep back to a known state: an hour behind, no pass in flight, last success now (the migrator is the only role that may). */
  const resetRow = (): void => {
    asMigrator(
      `UPDATE ops.sweep_watermark SET watermark_at = now() - interval '1 hour', last_success_at = now(), last_completed_at = now(),
         cursor_at = NULL, cursor_applicant_id = NULL, pass_started_at = NULL WHERE sweep_key = '${KEY}'`,
    );
  };
  const row = (): string =>
    adminSql(
      `SELECT (cursor_at IS NOT NULL)::text || ':' || extract(epoch FROM watermark_at)::bigint FROM ops.sweep_watermark WHERE sweep_key = '${KEY}'`,
    );

  /** A document with a WRONG clock whose applicant has a closed application: the recompute must move the clock to closed_at + 90 d. */
  const wrongClock = (updatedAt: string): { docId: string; appId: string } => {
    const applicantId = randomUUID();
    const docId = randomUUID();
    const appId = randomUUID();
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at, created_at, purge_after)
         VALUES ('${docId}', '${applicantId}', '${docId}', 'PASSPORT', 'doc/${docId}/q', 100, 'application/pdf', '${docId.replaceAll('-', '').padEnd(64, '0')}', 'VALIDATED', 'doc/${docId}/c', '{}', now(), now() - interval '100 days', date_trunc('second', now() + interval '700 days'));
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, closed_at, priced_profile_version, priced_at, updated_at)
         VALUES ('${appId}', '${applicantId}', '${appId}', '${appId}', 'p', '${appId}', 's', 'CANCELLED_INELIGIBLE', date_trunc('second', now() - interval '3 days'), 1, now(), ${updatedAt})`,
    );
    return { docId, appId };
  };
  const moved = (docId: string, appId: string): boolean =>
    adminSql(
      `SELECT (extract(epoch FROM d.purge_after)::bigint = extract(epoch FROM a.closed_at + interval '90 days')::bigint)::text
         FROM vault.document d, apps.application a WHERE d.id = '${docId}' AND a.id = '${appId}'`,
    ) === 'true';
  /** How many applicants the next pass has to walk (the selection of `recomputeClocks`). */
  const walkable = (): number =>
    Number(
      adminSql(
        `SELECT count(DISTINCT a.applicant_id) FROM apps.application a
          WHERE a.updated_at >= (SELECT watermark_at FROM ops.sweep_watermark WHERE sweep_key = '${KEY}')
            AND EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = a.applicant_id AND d.purge_after IS NOT NULL)`,
      ),
    );

  /** Runs of limit 2 x 1 batch until the pass wraps; every non-final run must leave a cursor and an UNMOVED watermark. */
  const walkPass = async (): Promise<number> => {
    let runs = 0;
    for (;;) {
      const watermarkBefore = row().split(':')[1];
      const out = await store(1).recomputeClocks(2, new Date());
      runs += 1;
      if (out.wrapped) return runs;
      expect(row(), `after run ${runs}`).toBe(`true:${watermarkBefore ?? ''}`);
      if (runs > 60) throw new Error('the pass does not converge (the stall)');
    }
  };

  it('(e) every key of SWEEP_KEYS has a seeded row on a fresh database (a sweep that never runs goes stale instead of being invisible)', () => {
    for (const key of Object.values(SWEEP_KEYS))
      expect(adminSql(`SELECT count(*) FROM ops.sweep_watermark WHERE sweep_key = '${key}'`), key).toBe('1');
  });

  it('(a) five applicants whose applications share ONE updated_at (a bulk UPDATE), limit 2 x 1 batch: every run before the last leaves a cursor and an unmoved watermark, the pass completes in floor(N/2) + 1 runs, all five clocks move and the watermark advances', async () => {
    resetRow();
    const tied = Array.from({ length: 5 }, () => wrongClock("now() - interval '10 minutes'"));
    adminSql(
      `SET session_replication_role = replica; UPDATE apps.application SET updated_at = date_trunc('millisecond', now()) - interval '10 minutes' WHERE id IN (${tied.map((t) => `'${t.appId}'`).join(',')})`,
    );
    const total = walkable();
    expect(total).toBeGreaterThanOrEqual(5);
    const before = Number(row().split(':')[1]);
    const runs = await walkPass();
    expect(runs).toBe(Math.floor(total / 2) + 1);
    for (const t of tied) expect(moved(t.docId, t.appId)).toBe(true);
    expect(row().startsWith('false:')).toBe(true); // the pass is over: no cursor
    expect(Number(row().split(':')[1])).toBeGreaterThan(before);
  }, 300_000);

  it('(b) five applicants whose updated_at differ by 100 MICROseconds inside one millisecond: the text cursor walks them all (a millisecond Date cursor re-admits the tie group: the failing control below)', async () => {
    resetRow();
    const micro = Array.from({ length: 5 }, (_unused, i) =>
      wrongClock(
        `date_trunc('millisecond', now()) - interval '9 minutes' + interval '${(i + 1) * 100} microseconds'`,
      ),
    );
    const total = walkable();
    const runs = await walkPass();
    expect(runs).toBe(Math.floor(total / 2) + 1);
    for (const t of micro) expect(moved(t.docId, t.appId)).toBe(true);
  }, 300_000);

  it('FAILING CONTROL for (a)/(b): the pre-fix keyset (the cursor bound back as a JS Date, millisecond precision) re-admits the applicant AT the cursor; the text keyset does not', async () => {
    resetRow();
    const micro = Array.from({ length: 4 }, (_unused, i) =>
      wrongClock(
        `date_trunc('millisecond', now()) - interval '8 minutes' + interval '${(i + 1) * 100} microseconds'`,
      ),
    );
    const since = adminSql(`SELECT (now() - interval '9 minutes')::text`);
    const mine = micro.map((m) => `'${m.appId}'`).join(',');
    const batch = (cursor: { at: string | Date; id: string } | undefined) =>
      sql<{ applicant_id: string; at_text: string; at: Date }>`
        SELECT a.applicant_id, max(a.updated_at)::text AS at_text, max(a.updated_at) AS at
          FROM apps.application a
         WHERE a.updated_at >= ${since}::timestamptz AND a.id IN (${sql.raw(mine)})
         GROUP BY a.applicant_id
        HAVING ${cursor === undefined ? sql`TRUE` : sql`(max(a.updated_at), a.applicant_id) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`}
         ORDER BY max(a.updated_at), a.applicant_id LIMIT 2`.execute(db);
    const first = (await batch(undefined)).rows;
    const last = first[1];
    if (last === undefined) throw new Error('the fixture did not produce two rows');
    // the pre-fix path: node-pg hands a Date (milliseconds) back as the cursor
    const asDate = (await batch({ at: new Date(last.at), id: last.applicant_id })).rows.map(
      (r) => r.applicant_id,
    );
    expect(asDate, 'the Date cursor re-admits the applicant it just walked').toContain(last.applicant_id);
    const asText = (await batch({ at: last.at_text, id: last.applicant_id })).rows.map((r) => r.applicant_id);
    expect(asText).not.toContain(last.applicant_id);
    expect(asText).not.toContain(first[0]?.applicant_id);
  });

  it('(c) FAILING CONTROLS as app_core: an UPDATE that leaves the cursor unchanged is 42501 SWEEP_NO_PROGRESS; a watermark in the future is 23514; an INSERT of a new key is 42501; a watermark regression is 42501 SWEEP_WATERMARK_REGRESSION', async () => {
    resetRow();
    asMigrator(
      `UPDATE ops.sweep_watermark SET cursor_at = now() - interval '30 minutes', cursor_applicant_id = '00000000-0000-4000-8000-000000000001', pass_started_at = now() - interval '20 minutes' WHERE sweep_key = '${KEY}'`,
    );
    const fail = async (work: Promise<unknown>) => {
      try {
        await work;
      } catch (error) {
        return { code: pgErrorCode(error), message: error instanceof Error ? error.message : '' };
      }
      throw new Error('expected the statement to be refused');
    };
    expect(
      await fail(
        sql`UPDATE ops.sweep_watermark SET cursor_at = cursor_at, cursor_applicant_id = cursor_applicant_id WHERE sweep_key = ${KEY}`.execute(
          db,
        ),
      ),
    ).toEqual({ code: '42501', message: 'SWEEP_NO_PROGRESS' });
    expect(
      (
        await fail(
          sql`UPDATE ops.sweep_watermark SET watermark_at = now() + interval '1 day', cursor_at = NULL, cursor_applicant_id = NULL, pass_started_at = NULL WHERE sweep_key = ${KEY}`.execute(
            db,
          ),
        )
      ).code,
    ).toBe('23514');
    expect(
      (
        await fail(
          sql`INSERT INTO ops.sweep_watermark (sweep_key, watermark_at, last_success_at, last_run_id, last_completed_at)
          VALUES ('some-new-sweep', now(), now(), ${randomUUID()}::uuid, now())`.execute(db),
        )
      ).code,
    ).toBe('42501');
    expect(
      await fail(
        sql`UPDATE ops.sweep_watermark SET watermark_at = watermark_at - interval '1 minute', cursor_at = NULL, cursor_applicant_id = NULL, pass_started_at = NULL WHERE sweep_key = ${KEY}`.execute(
          db,
        ),
      ),
    ).toEqual({ code: '42501', message: 'SWEEP_WATERMARK_REGRESSION' });
    // the TS adapter maps the database's refusal to a typed error
    await expect(
      watermarks().savePartial(KEY, {
        cursor: {
          atText: adminSql(`SELECT cursor_at::text FROM ops.sweep_watermark WHERE sweep_key = '${KEY}'`),
          applicantId: '00000000-0000-4000-8000-000000000001',
        },
        passStartedAtText: adminSql(
          `SELECT pass_started_at::text FROM ops.sweep_watermark WHERE sweep_key = '${KEY}'`,
        ),
        runId: randomUUID(),
      }),
    ).rejects.toBeInstanceOf(SweepNoProgressError);
    // CONTROL (must pass): a cursor that moved forward is accepted and the database stamps last_success_at itself
    await sql`UPDATE ops.sweep_watermark SET cursor_at = cursor_at + interval '1 minute', last_success_at = '2000-01-01' WHERE sweep_key = ${KEY}`.execute(
      db,
    );
    expect(
      adminSql(
        `SELECT (last_success_at > now() - interval '1 minute')::text FROM ops.sweep_watermark WHERE sweep_key = '${KEY}'`,
      ),
    ).toBe('true');
    resetRow();
  });

  it('(d) the stale alarm has two clauses: a success older than two periods; a completed pass older than six periods although every run succeeded; a fresh run is not stale; a row that is missing is stale and READING it is SweepNotSeededError', async () => {
    resetRow();
    const stale = (): Promise<boolean> => watermarks().isStale(KEY, { periodMs: 60_000 });
    expect(await stale()).toBe(false);
    asMigrator(
      `UPDATE ops.sweep_watermark SET watermark_at = now() - interval '2 hours', last_success_at = now() - interval '3 minutes', last_completed_at = now() - interval '3 minutes' WHERE sweep_key = '${KEY}'`,
    );
    expect(await stale()).toBe(true); // clause 1
    asMigrator(
      `UPDATE ops.sweep_watermark SET last_success_at = now(), last_completed_at = now() - interval '7 minutes' WHERE sweep_key = '${KEY}'`,
    );
    expect(await stale()).toBe(true); // clause 2: runs succeed, the pass never completes
    asMigrator(
      `UPDATE ops.sweep_watermark SET last_completed_at = now() - interval '5 minutes' WHERE sweep_key = '${KEY}'`,
    );
    expect(await stale()).toBe(false); // 5 < 6 periods: control
    // a real, completed run clears both clauses
    await store(10).recomputeClocks(100_000, new Date());
    expect(await stale()).toBe(false);
    expect(
      adminSql(
        `SELECT (last_completed_at > now() - interval '1 minute')::text FROM ops.sweep_watermark WHERE sweep_key = '${KEY}'`,
      ),
    ).toBe('true');
    // a missing row (a deployment fault)
    const saved = adminSql(
      `SELECT row_to_json(w)::text FROM ops.sweep_watermark w WHERE sweep_key = '${KEY}'`,
    );
    asMigrator(`DELETE FROM ops.sweep_watermark WHERE sweep_key = '${KEY}'`);
    try {
      expect(await stale()).toBe(true);
      await expect(watermarks().read(KEY)).rejects.toBeInstanceOf(SweepNotSeededError);
      await expect(store(1).recomputeClocks(10, new Date())).rejects.toBeInstanceOf(SweepNotSeededError);
    } finally {
      asMigrator(
        `INSERT INTO ops.sweep_watermark SELECT * FROM json_populate_record(NULL::ops.sweep_watermark, '${saved.replaceAll("'", "''")}'::json)`,
      );
    }
    resetRow();
  });
});
