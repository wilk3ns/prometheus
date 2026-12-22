import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cassetteKey, cassetteMaterialFor, writeCassette } from '@prometheus/ai';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  type BlueprintCatalog,
} from './support/blueprint-it.js';
import { GOOD, td3Lines } from './support/passport-fixtures.js';
import { ScriptedSandbox, sha } from './support/scripted-sandbox.js';
import { KyselyDocumentStore } from '../src/modules/vault/index.js';
import { testIds } from './support/ids.js';

/**
 * [T5-M-C][TC-16 HIGH-1, MEDIUM-1] verdict reuse and post-verdict effects against the real engine, database and router (replay):
 *  - a transient verdict (model unavailable, a lying declaration) is never reused: the same bytes are judged and metered again,
 *  - a verdict that is a statement about the bytes (WRONG_DOCUMENT_TYPE) IS reused at $0 (control),
 *  - a document whose effects failed to the end of their retries stays VALIDATED, unlinked, and WF-21 re-drives the effects only.
 */
const NAME = 'Mammadov Elchin';
const DOB = '1999-05-04';
/** One passport raster per test: a raster hash shared by documents with different inputs is a CDR collision (by design). */
const PASSPORT_RASTERS = {
  vlm: Buffer.from(`preview-passport-vlm-${randomUUID()}`),
  mismatch: Buffer.from(`preview-passport-mismatch-${randomUUID()}`),
  effects: Buffer.from(`preview-passport-effects-${randomUUID()}`),
} as const;
const WRONG_RASTER = Buffer.from(`preview-wrong-doc-${randomUUID()}`);
const FINAL = ['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE'];

describe('[T5-M-C][TC-16] verdict reuse and post-verdict effects', () => {
  const sandbox = new ScriptedSandbox();
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let cat: BlueprintCatalog;
  let filler: BlueprintCatalog;
  const db = () => h.runtime.db;

  beforeAll(async () => {
    cat = await seedBlueprintCatalog(`c3${randomUUID().slice(0, 6)}`);
    filler = await seedBlueprintCatalog(`c3f${randomUUID().slice(0, 5)}`);
    const dir = mkdtempSync(join(tmpdir(), 'cycle3-cassettes-'));
    const put = (material: ReturnType<typeof cassetteMaterialFor>, answer: object, note: string) =>
      writeCassette(dir, {
        key: cassetteKey(material),
        material,
        note,
        response: { kind: 'GENERATE', text: JSON.stringify(answer), inputTokens: 1_800, outputTokens: 260 },
      });
    const image = (b: Buffer) => ({
      mime: 'image/jpeg' as const,
      base64: b.toString('base64'),
      sha256: sha(b),
    });
    for (const raster of Object.values(PASSPORT_RASTERS))
      put(
        cassetteMaterialFor(
          {
            route: 'RTE-doc.vlm',
            vars: { declared_class: 'PASSPORT_BIO', slot: 'PASSPORT' },
            images: [image(raster)],
          },
          'gg.flash',
        ),
        {
          doc_class: 'PASSPORT_BIO',
          confidence: 0.97,
          tamper_flags: [],
          mrz_lines: td3Lines(GOOD),
          printed_name_latin: NAME,
          expiry_date: '2032-01-01',
        },
        'cycle3 passport read',
      );
    put(
      cassetteMaterialFor(
        {
          route: 'RTE-doc.vlm',
          vars: { declared_class: 'TRANSCRIPT_OF_RECORDS', slot: 'TRANSCRIPT_OF_RECORDS' },
          images: [image(WRONG_RASTER)],
        },
        'gg.flash',
      ),
      {
        doc_class: 'PASSPORT_BIO',
        confidence: 0.97,
        tamper_flags: [],
        mrz_lines: null,
        printed_name_latin: null,
        expiry_date: null,
      },
      'cycle3 a passport page uploaded as a transcript',
    );
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false', AI_CASSETTE_DIR: dir },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          stallAfterMs: 20_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
        },
        wrapAdapters: (real) => ({ ...real, sandbox }),
        vaultWorkflow: {
          retry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          sandboxRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
        },
      },
    );
    sandbox.store = h.runtime.adapters.vaultStore;
    c = commerceIt(() => h);
  }, 180_000);
  afterAll(async () => {
    await h?.close();
  });

  const api = (s: Session, method: string, path: string, body?: unknown) =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(method === 'POST' ? { idem: true } : {}),
    });

  async function owner(tag: string) {
    const s = await c.buyer(`c3-${tag}`, { full_name_latin: NAME, dob: DOB });
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const apps = await waitFor('applications resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const app = apps.find((a) => a.program_id === cat.item.program_id);
    const sibling = apps.find((a) => a.id !== app?.id);
    if (app === undefined || sibling === undefined) throw new Error('applications missing');
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE id = ${sibling.id}::uuid`.execute(
      db(),
    );
    return { s, app };
  }

  const slotOf = async (applicantId: string, code: string): Promise<string> => {
    const found = await db()
      .selectFrom('apps.slot_group')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('requirement_code', '=', code)
      .executeTakeFirst();
    if (found !== undefined) return found.id;
    const id = randomUUID();
    await sql`INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES (${id}::uuid, ${applicantId}::uuid, ${code})`.execute(
      db(),
    );
    return id;
  };

  async function upload(s: Session, slotId: string, bytes: Buffer) {
    const r = await api(s, 'POST', '/documents/upload-url', {
      slot_group_id: slotId,
      size_bytes: bytes.length,
      mime: 'application/pdf',
    });
    if (r.status !== 201) throw new Error(`upload-url answered ${r.status}: ${JSON.stringify(r.body)}`);
    const put = await fetch(String(r.body['upload_url']), {
      method: 'PUT',
      headers: r.body['headers'] as Record<string, string>,
      body: new Uint8Array(bytes),
    });
    expect(put.status).toBe(200);
    return { id: String(r.body['document_id']), sha: sha(bytes) };
  }
  const settled = (s: Session, id: string) =>
    waitFor(
      `document ${id} final`,
      async () => {
        const r = await api(s, 'GET', `/documents/${id}`);
        return FINAL.includes(String(r.body['validation_status'])) ? r.body : undefined;
      },
      90_000,
    );
  const run = async (s: Session, d: { id: string; sha: string }, claimed = d.sha) => {
    expect((await api(s, 'POST', `/documents/${d.id}/confirm`, { sha256: claimed })).status).toBe(202);
    return settled(s, d.id);
  };
  const metered = (documentId: string): number =>
    Number(
      adminSql(`SELECT count(*) FROM vault.metered_call WHERE idempotency_key = 'doc_vlm:${documentId}'`),
    );
  const ledger = (documentId: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM econ.ai_usage_ledger WHERE idempotency_key LIKE 'wf04:${documentId}:vlm%'`,
      ),
    );

  describe('[HIGH-1] which prior verdict is reused', () => {
    it('the model was unavailable for document A (GLANCE VLM_UNAVAILABLE): the SAME bytes as document B, with the model up, are judged again: VALIDATED, exactly 1 new metered call and 1 ledger row', async () => {
      const { s } = await owner('vlm');
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const bytes = Buffer.from(`passport-bytes-${randomUUID()}`);
      const a = await upload(s, slot, bytes);
      sandbox.scripts.set(a.id, {}); // a raster no cassette knows: the replay router answers a miss = the model is unavailable
      const doneA = await run(s, a);
      expect(doneA['validation_status']).toBe('NEEDS_HUMAN_GLANCE');
      expect(doneA['reason_codes']).toEqual(['VLM_UNAVAILABLE']);
      const b = await upload(s, slot, bytes);
      sandbox.scripts.set(b.id, { rasterBytes: PASSPORT_RASTERS.vlm });
      const doneB = await run(s, b);
      expect(doneB['validation_status'], JSON.stringify(doneB)).toBe('VALIDATED');
      expect(metered(b.id)).toBe(1);
      expect(ledger(b.id)).toBe(1);
    }, 180_000);

    it('a document whose declared hash lied (INPUT_SHA256_MISMATCH) does not lend its verdict to the correct re-upload of the real bytes: VALIDATED', async () => {
      const { s } = await owner('mismatch');
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const bytes = Buffer.from(`passport-bytes-${randomUUID()}`);
      const liar = await upload(s, slot, bytes);
      sandbox.scripts.set(liar.id, { measured: sha(bytes) });
      const refused = await run(s, liar, sha('something else')); // declared != measured
      expect(refused['validation_status']).toBe('REJECTED');
      expect(refused['reason_codes']).toEqual(['INPUT_SHA256_MISMATCH']);
      const right = await upload(s, slot, bytes);
      sandbox.scripts.set(right.id, { rasterBytes: PASSPORT_RASTERS.mismatch });
      const done = await run(s, right);
      expect(done['validation_status'], JSON.stringify(done)).toBe('VALIDATED');
      expect(metered(right.id)).toBe(1);
    }, 180_000);

    it('CONTROL: a verdict that IS about the bytes (WRONG_DOCUMENT_TYPE) is reused at $0: no new metered call, no ledger row', async () => {
      const { s } = await owner('wrong');
      const slot = await slotOf(s.applicantId, 'TRANSCRIPT_OF_RECORDS');
      const bytes = Buffer.from(`transcript-bytes-${randomUUID()}`);
      const a = await upload(s, slot, bytes);
      sandbox.scripts.set(a.id, { rasterBytes: WRONG_RASTER });
      const doneA = await run(s, a);
      expect(doneA['reason_codes']).toEqual(['WRONG_DOCUMENT_TYPE']);
      expect(metered(a.id)).toBe(1);
      const b = await upload(s, slot, bytes);
      sandbox.scripts.set(b.id, { rasterBytes: WRONG_RASTER });
      const doneB = await run(s, b);
      expect(doneB['validation_status']).toBe('REJECTED');
      expect(doneB['reason_codes']).toEqual(['WRONG_DOCUMENT_TYPE']);
      expect(metered(b.id)).toBe(0);
      expect(ledger(b.id)).toBe(0);
    }, 180_000);
  });

  describe('[MEDIUM-1] post-verdict effects', () => {
    it('the link fails to the end of its retries: the document is VALIDATED and unlinked, the run is over; one WF-21 tick later the item is VALIDATED and the application READY_TO_SUBMIT', async () => {
      const { s, app } = await owner('effects');
      // only the passport gates this application
      await sql`UPDATE apps.checklist_item SET is_mandatory = false WHERE application_id = ${app.id}::uuid AND requirement_code <> 'PASSPORT'`.execute(
        db(),
      );
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const d = await upload(s, slot, Buffer.from(`passport-bytes-${randomUUID()}`));
      sandbox.scripts.set(d.id, { rasterBytes: PASSPORT_RASTERS.effects });
      adminSql(`CREATE OR REPLACE FUNCTION apps.smoke_block_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
                  IF NEW.linked_document_id IS NOT NULL THEN RAISE EXCEPTION 'link blocked by the test'; END IF; RETURN NEW; END $$`);
      adminSql(
        `CREATE TRIGGER trg_block_link BEFORE UPDATE ON apps.checklist_item FOR EACH ROW EXECUTE FUNCTION apps.smoke_block_link()`,
      );
      try {
        expect((await api(s, 'POST', `/documents/${d.id}/confirm`, { sha256: d.sha })).status).toBe(202);
        await waitFor(
          'the run to end',
          async () =>
            (await h.runtime.vault.validation?.workflowState(d.id)) === 'TERMINAL' ? true : undefined,
          60_000,
        );
      } finally {
        adminSql(`DROP TRIGGER IF EXISTS trg_block_link ON apps.checklist_item`);
        adminSql(`DROP FUNCTION IF EXISTS apps.smoke_block_link()`); // a stray superuser-owned function would break the catalogue invariants of other suites
      }
      const row = await db()
        .selectFrom('vault.document')
        .select(['validation_status', 'effects_done_at'])
        .where('id', '=', d.id)
        .executeTakeFirstOrThrow();
      expect(row.validation_status).toBe('VALIDATED');
      expect(row.effects_done_at).toBeNull();
      const item = () =>
        db()
          .selectFrom('apps.checklist_item')
          .select(['status', 'linked_document_id'])
          .where('application_id', '=', app.id)
          .where('requirement_code', '=', 'PASSPORT')
          .executeTakeFirstOrThrow();
      expect((await item()).linked_document_id).toBeNull();
      // a young failure is left alone (control), an old one is re-driven
      // the sweep is shared with the other documents of the database: ask whether THIS document got a fresh run. [H7: superseded] the run
      // id is no longer a clock bucket (`floor(now/10min)+1`): the sweep reads the engine's workflow table and the first re-drive is run 1
      const restarted = async (): Promise<boolean> =>
        (await h.runtime.vault.validation?.workflowState(d.id, 1)) !== 'NONE';
      await h.runtime.vault.restartSweep();
      expect(await restarted()).toBe(false);
      await sql`UPDATE vault.document SET updated_at = now() - interval '30 minutes' WHERE id = ${d.id}::uuid`.execute(
        db(),
      );
      await h.runtime.vault.restartSweep();
      expect(await restarted()).toBe(true);
      await waitFor(
        'the item validated',
        async () => ((await item()).status === 'VALIDATED' ? true : undefined),
        60_000,
      );
      const after = await db()
        .selectFrom('apps.application')
        .select('status')
        .where('id', '=', app.id)
        .executeTakeFirstOrThrow();
      expect(after.status).toBe('READY_TO_SUBMIT');
      // the stamp is the workflow step AFTER the one that links the item (`validate-document.ts`), so it is waited for, not read at once
      await waitFor(
        'the effects stamped as done',
        async () => {
          const done = await db()
            .selectFrom('vault.document')
            .select('effects_done_at')
            .where('id', '=', d.id)
            .executeTakeFirstOrThrow();
          return done.effects_done_at === null ? undefined : true;
        },
        60_000,
      );
    }, 240_000);
  });

  describe('[MEDIUM-3] retention clocks', () => {
    /** A buyer with one live application and one validated document (no clock). */
    async function holder(tag: string) {
      const { s, app } = await owner(tag);
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const id = randomUUID();
      await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at)
                VALUES (${id}::uuid, ${s.applicantId}::uuid, ${slot}::uuid, 'PASSPORT', ${`doc/${id}/q`}, 100, 'application/pdf', ${sha(id)}, 'VALIDATED', ${`doc/${id}/c`}, '{}'::jsonb, now())`.execute(
        db(),
      );
      const clock = async () =>
        (
          await db()
            .selectFrom('vault.document')
            .select('purge_after')
            .where('id', '=', id)
            .executeTakeFirstOrThrow()
        ).purge_after;
      return { s, app, id, clock };
    }
    const decide = (appId: string) =>
      sql`UPDATE apps.application SET status = 'DECISION_RECEIVED', decision_outcome = 'ACCEPTED', decided_at = now() WHERE id = ${appId}::uuid`.execute(
        db(),
      );

    it('three applicants whose application still waits fill a batch of three; the applicant who is FINAL (the greatest id, last in the order) still gets a clock in that one tick', async () => {
      const waiting = [await holder('ret-w1'), await holder('ret-w2'), await holder('ret-w3')];
      const final = await holder('ret-final');
      await decide(final.app.id);
      const store = new KyselyDocumentStore(db(), testIds());
      expect(await store.startRetentionClocks(3)).toBeGreaterThanOrEqual(1);
      expect(await final.clock()).not.toBeNull();
      // control: nobody who is still waiting got a clock
      for (const w of waiting) expect(await w.clock()).toBeNull();
    }, 240_000);

    it('a started clock is cleared again when a new active application appears, so the documents of a live application are never purged; with every application final again it restarts', async () => {
      const t = await holder('ret-clear');
      await decide(t.app.id);
      const store = new KyselyDocumentStore(db(), testIds());
      await store.startRetentionClocks(500);
      expect(await t.clock()).not.toBeNull();
      // a stable control: a clock of a still-final applicant survives the reverse pass
      expect(await store.clearStaleRetentionClocks(500)).toBeGreaterThanOrEqual(0);
      expect(await t.clock()).not.toBeNull();
      await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS', decision_outcome = NULL, decided_at = NULL WHERE id = ${t.app.id}::uuid`.execute(
        db(),
      );
      expect(await store.clearStaleRetentionClocks(500)).toBeGreaterThanOrEqual(1);
      expect(await t.clock()).toBeNull();
      await decide(t.app.id);
      await store.startRetentionClocks(500);
      expect(await t.clock()).not.toBeNull();
    }, 240_000);
  });
});
