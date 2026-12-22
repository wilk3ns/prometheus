import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlobErasureDrainer,
  type DurableRecordPurgePort,
} from '../src/modules/vault/infra/blob-erasure-drainer.js';
import { adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { ScriptedSandbox } from './support/scripted-sandbox.js';
import { waitFor } from './support/blueprint-it.js';
import { vaultIt } from './support/vault-it.js';

/**
 * [ENG-T8 P8a, architect ruling C2 N-1][guardrails: GDPR Art. 9(2)(a) withdrawal and Art. 17 erasure reach the durable workflow records, whose inputs and step outputs hold the document's hashes]
 * The REAL engine runs a health document's validation; the erasure queue's drain then purges the engine's records of it (`DBOS.deleteWorkflows`, no new grant), never while a run is active.
 */
describe('[ENG-T8 P8a][N-1] the durable records of an erased document', () => {
  const sandbox = new ScriptedSandbox();
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  let v: ReturnType<typeof vaultIt>;
  let startedAt = '';
  const events: Array<Record<string, unknown>> = [];
  const q = (text: string): string => adminSql(text);
  const db = () => h.runtime.db;

  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' },
      undefined,
      {
        wrapAdapters: (real) => ({ ...real, sandbox }),
        // exhaustible schedules: the production ones wait the better part of an hour
        vaultWorkflow: {
          retry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          sandboxRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
        },
      },
    );
    sandbox.store = h.runtime.adapters.vaultStore;
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    v = vaultIt(() => h);
  }, 180_000);
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    await h?.close();
  });

  const buyer = async (tag: string) => {
    const s = await c.buyer(tag);
    const placed = await c.placeOrder(s, [cat.t1, cat.t2]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.t1.program_id)
      .executeTakeFirstOrThrow();
    q(`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = '${app.id}'`);
    return { s, app };
  };
  const drainer = (purge: DurableRecordPurgePort | undefined = h.runtime.vault.validation) =>
    new BlobErasureDrainer(db(), h.runtime.adapters.vaultBlobs, (e) => events.push(e), purge);
  const records = (doc: string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const t of ['workflow_status', 'workflow_input', 'workflow_output', 'operation_outputs'])
      out[t] = Number(
        q(
          `SELECT count(*) FROM dbos_core.${t} WHERE workflow_uuid = 'wf04:${doc}' OR workflow_uuid LIKE 'wf04:${doc}:r%' OR workflow_uuid = 'wf04-sbx:${doc}' OR workflow_uuid LIKE 'wf04-sbx:${doc}:r%'`,
        ),
      );
    return out;
  };
  const total = (doc: string): number => Object.values(records(doc)).reduce((a, b) => a + b, 0);
  const queueOf = (doc: string): string =>
    q(
      `SELECT coalesce(string_agg(object_key, ',' ORDER BY object_key), '') FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/${doc}/%'`,
    );
  const dueNow = (doc: string): void =>
    void q(`UPDATE vault.blob_erasure_queue SET not_before = now() WHERE object_key LIKE 'doc/${doc}/%'`);
  const withdraw = (s: Session) =>
    call(h, 'POST', '/api/v1/me/consents/art9-health/withdraw', { token: s.accessToken, body: {} });

  /** A health document (MEDICAL_CERTIFICATE, with its consent) uploaded and confirmed; the sandbox answers after `delayMs`. */
  const healthRun = async (tag: string, script: { delayMs?: number; failJob?: boolean } = {}) => {
    const b = await buyer(tag);
    const slot = await v.addSlot(b.s.applicantId, b.app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
    const d = await v.upload(b.s, slot, undefined, { health: true });
    sandbox.scripts.set(d.id, script);
    expect((await v.confirm(b.s, d)).status).toBe(202);
    return { ...b, doc: d.id };
  };
  const engineIdle = (doc: string): boolean =>
    q(
      `SELECT count(*) FROM dbos_core.workflow_status WHERE (workflow_uuid LIKE 'wf04:${doc}%' OR workflow_uuid LIKE 'wf04-sbx:${doc}%') AND status IN ('PENDING','ENQUEUED','DELAYED')`,
    ) === '0';

  /** `settled` is the document's status; the engine writes its own last records after it, so nothing is counted, drained or purged until no run of the document is under way. */
  const finished = async (s: Session, doc: string) => {
    const done = await v.settled(s, doc);
    await waitFor('the runs ended', () => (engineIdle(doc) ? true : undefined), 60_000);
    return done;
  };

  it('a finished health run is purged after the withdrawal: zero rows for BOTH id prefixes in all four engine tables (CONTROL: before the drain they exist; the purge call removed leaves them)', async () => {
    const r = await healthRun('n1-purge');
    const done = await finished(r.s, r.doc);
    expect(done['validation_status']).toBe('NEEDS_HUMAN_GLANCE');
    const before = records(r.doc);
    for (const [table, n] of Object.entries(before)) expect(n, table).toBeGreaterThan(0);
    expect(
      Number(q(`SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid = 'wf04-sbx:${r.doc}'`)),
    ).toBe(1);
    expect((await withdraw(r.s)).status).toBe(200);
    await drainer().drain();
    expect(records(r.doc)).toEqual({
      workflow_status: 0,
      workflow_input: 0,
      workflow_output: 0,
      operation_outputs: 0,
    });
    expect(queueOf(r.doc)).toBe('');
  }, 120_000);

  it('a withdrawal while the run is still going leaves its records and the queue rows (re-armed 5 minutes ahead, P1 after 24 h); once the run ends the next drain removes them (CONTROL: the active check removed deletes a running run)', async () => {
    const r = await healthRun('n1-active', { delayMs: 9_000 });
    await waitFor('sandbox started', () => (sandbox.jobs.includes(r.doc) ? true : undefined), 30_000);
    expect((await withdraw(r.s)).status).toBe(200);
    const report = await drainer().drain();
    expect(report.failed).toBe(0);
    expect(total(r.doc)).toBeGreaterThan(0);
    expect(engineIdle(r.doc)).toBe(false);
    expect(queueOf(r.doc)).toBe(`doc/${r.doc}/c,doc/${r.doc}/p,doc/${r.doc}/q`);
    expect(
      q(
        `SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/${r.doc}/%' AND not_before > now() + interval '4 minutes'`,
      ),
    ).toBe('3');
    expect(events.filter((e) => e['event'] === 'DURABLE_RECORD_ERASURE_STUCK')).toEqual([]);
    // a row older than 24 hours that is still blocked pages P1
    q(
      `UPDATE vault.blob_erasure_queue SET enqueued_at = now() - interval '25 hours', not_before = now() WHERE object_key LIKE 'doc/${r.doc}/%'`,
    );
    const stuckDrainer = drainer();
    await stuckDrainer.drain();
    const stuck = (): Array<Record<string, unknown>> =>
      events.filter((e) => e['event'] === 'DURABLE_RECORD_ERASURE_STUCK' && e['documentId'] === r.doc);
    // [P8a delta N-1] three queue rows, several passes: ONE page for the document (CONTROL: the per-row page gave 3 here, 9 after three passes)
    expect(stuck()).toHaveLength(1);
    expect(stuck()[0]?.['severity']).toBe('P1');
    for (let pass = 0; pass < 2; pass += 1) {
      dueNow(r.doc);
      await stuckDrainer.drain();
    }
    expect(stuck()).toHaveLength(1);
    await waitFor('run ended', () => (engineIdle(r.doc) ? true : undefined), 60_000);
    const state = q(
      `SELECT validation_status || '|' || (out_sha256 IS NULL) FROM vault.document WHERE id = '${r.doc}'`,
    );
    expect(state).toBe('REJECTED|true');
    dueNow(r.doc);
    await drainer().drain();
    expect(total(r.doc)).toBe(0);
    expect(queueOf(r.doc)).toBe('');
  }, 150_000);

  it("[P8a delta M-2] purging one withdrawn document leaves every other document's records in all four engine tables, and a workflow whose id merely starts with the purged id (CONTROL: the exact-or-:r<n> filter removed deletes the decoy)", async () => {
    const a = await healthRun('n1-two-a');
    const b = await healthRun('n1-two-b');
    await finished(a.s, a.doc);
    await finished(b.s, b.doc);
    const keptBefore = records(b.doc);
    const queueBefore = queueOf(b.doc);
    for (const [table, n] of Object.entries(keptBefore)) expect(n, table).toBeGreaterThan(0);
    // a decoy: a copy of A's finished run under an id that only STARTS with A's workflow id (another workflow family, not a run of A)
    const decoy = `wf04:${a.doc}:other`;
    q(
      `CREATE TEMP TABLE d_status AS SELECT * FROM dbos_core.workflow_status WHERE workflow_uuid = 'wf04:${a.doc}';
       UPDATE d_status SET workflow_uuid = '${decoy}';
       INSERT INTO dbos_core.workflow_status SELECT * FROM d_status;
       CREATE TEMP TABLE d_input AS SELECT * FROM dbos_core.workflow_input WHERE workflow_uuid = 'wf04:${a.doc}';
       UPDATE d_input SET workflow_uuid = '${decoy}';
       INSERT INTO dbos_core.workflow_input SELECT * FROM d_input`,
    );
    const decoyRows = (): number =>
      Number(q(`SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid = '${decoy}'`));
    expect(decoyRows()).toBe(1);
    expect((await withdraw(a.s)).status).toBe(200);
    await drainer().drain();
    expect(total(a.doc)).toBe(0);
    expect(records(b.doc)).toEqual(keptBefore);
    expect(decoyRows()).toBe(1);
    expect(queueOf(b.doc)).toBe(queueBefore);
  }, 150_000);

  it('a REJECTED document whose row is deleted (account erasure; trigger trg_document_blob_del) queues its quarantine key and the drain after 10 minutes purges the records (CONTROL: the old trigger queued nothing for a row that held no object)', async () => {
    const r = await healthRun('n1-rejected', { failJob: true });
    const done = await finished(r.s, r.doc);
    expect(done['validation_status']).toBe('REJECTED');
    expect(total(r.doc)).toBeGreaterThan(0);
    // the refusal queued the sandbox's objects and the untrusted upload; they are drained while the document still exists (its records stay), so the queue holds nothing of it
    dueNow(r.doc);
    await drainer().drain();
    expect(queueOf(r.doc)).toBe('');
    expect(total(r.doc)).toBeGreaterThan(0);
    // the trigger that executes vault.document_blob_lifecycle() on this DELETE exists and is enabled (migration-function-coverage counts code, not titles)
    expect(q(`SELECT tgenabled FROM pg_trigger WHERE tgname = 'trg_document_blob_del'`)).toBe('O');
    q(`DELETE FROM vault.document WHERE id = '${r.doc}'`);
    expect(queueOf(r.doc)).toContain(`doc/${r.doc}/q`);
    expect(
      q(
        `SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key = 'doc/${r.doc}/q' AND not_before > now() + interval '9 minutes'`,
      ),
    ).toBe('1');
    await drainer().drain();
    expect(total(r.doc)).toBeGreaterThan(0); // not yet due
    dueNow(r.doc);
    await drainer().drain();
    expect(total(r.doc)).toBe(0);
    expect(queueOf(r.doc)).toBe('');
  }, 120_000);

  it('a withdrawal that re-queues the key between the claim and the final DELETE keeps its row, and the next drain removes it (CONTROL: the not_before condition removed deletes the newer erasure)', async () => {
    const r = await healthRun('n1-lost-wakeup');
    await finished(r.s, r.doc);
    expect((await withdraw(r.s)).status).toBe(200);
    const real = h.runtime.vault.validation;
    if (real === undefined) throw new Error('no validation workflow');
    const racing = {
      purgeDocumentRecords: async (id: string) => {
        // what the withdrawal definer does to a row that is already queued: due now, attempts reset
        q(`UPDATE vault.blob_erasure_queue SET not_before = now() WHERE object_key = 'doc/${id}/q'`);
        return real.purgeDocumentRecords(id);
      },
    };
    await drainer(racing).drain();
    expect(queueOf(r.doc)).toBe(`doc/${r.doc}/q`);
    await drainer().drain();
    expect(queueOf(r.doc)).toBe('');
    expect(total(r.doc)).toBe(0);
  }, 120_000);

  it('the withdrawal definer re-arms a key that is already queued: due now and attempts back to 0 (CONTROL: ON CONFLICT DO NOTHING left it 1 hour ahead)', async () => {
    const b = await buyer('n1-rearm');
    const slot = await v.addSlot(b.s.applicantId, b.app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
    const d = await v.upload(b.s, slot, undefined, { health: true });
    q(
      `INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before, attempts) VALUES ('quarantine', 'doc/${d.id}/q', now() + interval '1 hour', 3)
       ON CONFLICT (bucket, object_key) DO UPDATE SET not_before = EXCLUDED.not_before, attempts = 3`,
    );
    expect((await withdraw(b.s)).status).toBe(200);
    expect(
      q(
        `SELECT (not_before <= now())::text || '|' || attempts FROM vault.blob_erasure_queue WHERE object_key = 'doc/${d.id}/q'`,
      ),
    ).toBe('true|0');
  }, 60_000);

  it('an ordinary document whose queue row is drained keeps its durable records (CONTROL: forcing erased = true would delete them)', async () => {
    const r = await healthRun('n1-keep');
    await finished(r.s, r.doc);
    const before = total(r.doc);
    expect(before).toBeGreaterThan(0);
    q(
      `INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before) VALUES ('clean-vault', 'doc/${r.doc}/c', now())`,
    );
    await drainer().drain();
    expect(total(r.doc)).toBe(before);
    expect(queueOf(r.doc)).not.toContain(`doc/${r.doc}/c`);
  }, 120_000);
});
