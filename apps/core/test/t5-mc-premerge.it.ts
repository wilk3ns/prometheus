import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  workflowStatus,
  type BlueprintCatalog,
} from './support/blueprint-it.js';
import { ScriptedSandbox, sha } from './support/scripted-sandbox.js';
import { BLUEPRINT_COMPILER_VERSION, KyselyBlueprintStore } from '../src/modules/apps/index.js';
import { KyselyDocumentStore } from '../src/modules/vault/index.js';
import { testIds } from './support/ids.js';
import { buildApp } from '../src/http/app.js';
import { clockDevRoutes, stripeFakeDevRoutes } from '../src/composition/dev-routes.js';

/**
 * [T5-M-C][TC-17 M-1..M-4, reviewer L-3] the pre-merge fixes against the real engine and database.
 *  - M-1 a stale-compiler artifact is never served; the current one is reused.
 *  - M-2 a re-driven OLDER document never displaces the link of a NEWER one (control: the newer one re-driven does).
 *  - M-3 the retention batch reaches a final applicant behind waiting ones (control: the pre-fix SELECT does not); the reverse pass
 *        protects a live application even after its clock expired (control: with no live application the documents are purged).
 *  - M-4 a purged VALIDATED document is never relinked (control: a held one is).
 *  - L-B every /api/v1/dev/* route (clock, sweep, stripe-fake) is a 404 when devEndpoints is false (control: reachable when true).
 *  - L-3 the effects re-drive tells a READY application the lost run already moved.
 */

describe('[T5-M-C][TC-17] pre-merge fixes', () => {
  const sandbox = new ScriptedSandbox();
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let cat: BlueprintCatalog;
  let filler: BlueprintCatalog;
  const db = () => h.runtime.db;

  beforeAll(async () => {
    cat = await seedBlueprintCatalog(`pm${randomUUID().slice(0, 6)}`);
    filler = await seedBlueprintCatalog(`pmf${randomUUID().slice(0, 5)}`);
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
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

  /** A buyer who has paid one order for `cat` + a filler; the cat application is the focus (the filler is cancelled). */
  async function buyer(tag: string, program: BlueprintCatalog = cat, withFiller: BlueprintCatalog = filler) {
    const s = await c.buyer(`pm-${tag}`, { full_name_latin: 'Mammadov Elchin', dob: '1999-05-04' });
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [program.item, withFiller.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const apps = await waitFor('applications resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const app = apps.find((a) => a.program_id === program.item.program_id);
    const sibling = apps.find((a) => a.id !== app?.id);
    if (app === undefined || sibling === undefined) throw new Error('applications missing');
    return { s, app, sibling };
  }
  /** `buyer` with the sibling closed, so the focus application alone decides retention and readiness. */
  async function owner(tag: string) {
    const b = await buyer(tag);
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE id = ${b.sibling.id}::uuid`.execute(
      db(),
    );
    return b;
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

  interface DocSeed {
    readonly applicantId: string;
    readonly slotId: string;
    readonly createdAgo: string;
    readonly held?: boolean;
    readonly effectsDone?: boolean;
    readonly purgeAfter?: string;
  }
  /** A VALIDATED passport document written directly (the pipeline is not under test here). */
  async function seedDocument(d: DocSeed): Promise<string> {
    const id = randomUUID();
    const held = d.held ?? true;
    await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at, purge_after, created_at, updated_at)
              VALUES (${id}::uuid, ${d.applicantId}::uuid, ${d.slotId}::uuid, 'PASSPORT', ${`doc/${id}/q`}, 100, 'application/pdf', ${sha(id)}, 'VALIDATED',
                      ${held ? `doc/${id}/c` : null}, '{}'::jsonb, ${d.effectsDone === true ? sql`now()` : null},
                      ${d.purgeAfter === undefined ? null : sql`date_trunc('second', now() - ${d.purgeAfter}::interval)`},
                      now() - ${d.createdAgo}::interval, now() - interval '30 minutes')`.execute(db());
    return id;
  }
  const itemOf = (applicationId: string, code: string) =>
    db()
      .selectFrom('apps.checklist_item')
      .select(['id', 'status', 'linked_document_id'])
      .where('application_id', '=', applicationId)
      .where('requirement_code', '=', code)
      .executeTakeFirstOrThrow();
  const effectsDone = async (id: string): Promise<boolean> =>
    (
      await db()
        .selectFrom('vault.document')
        .select('effects_done_at')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).effects_done_at !== null;
  /** Only the passport gates the application. */
  const passportOnly = (applicationId: string) =>
    sql`UPDATE apps.checklist_item SET is_mandatory = false WHERE application_id = ${applicationId}::uuid AND requirement_code <> 'PASSPORT'`.execute(
      db(),
    );

  // ---- M-1 ---------------------------------------------------------------------------------------------------
  describe('[TC-17 M-1] the compiler version is part of the artifact key', () => {
    const rowsOf = (compositeKey: string) =>
      db()
        .selectFrom('apps.compiled_blueprint')
        .select(['id', 'compiler_version', 'wiki_versions_hash'])
        .where('composite_key', '=', compositeKey)
        .orderBy('compiler_version')
        .execute();

    it('store: a row of compiler version 0 is invisible to the current compiler (and found by version 0); a persist writes its own row and a repeat reuses it', async () => {
      const b = await owner('m1-store');
      const stored = await db()
        .selectFrom('apps.compiled_blueprint')
        .selectAll()
        .where('id', '=', b.app.compiled_blueprint_id ?? '')
        .executeTakeFirstOrThrow();
      expect(stored.compiler_version).toBe(BLUEPRINT_COMPILER_VERSION);
      const store = new KyselyBlueprintStore(
        db(),
        createUuidV7Generator(systemClock),
        () => new Date(),
        () => undefined,
      );
      const key = stored.composite_key;
      const hash = stored.wiki_versions_hash;
      expect((await store.findBlueprint(key, hash, BLUEPRINT_COMPILER_VERSION))?.id).toBe(stored.id);
      expect(await store.findBlueprint(key, hash, 0)).toBeNull(); // control: the version is part of the lookup
      const rowId = (version: number): Promise<string> =>
        store.persistBlueprint(
          {
            compositeKey: key,
            versionsJson: stored.wiki_versions_json as Record<string, number>,
            versionsHash: hash,
            compilerVersion: version,
            payload: stored.payload_json as never,
          },
          stored.program_season_spec_id,
          stored.origin_equivalency_rule_id,
        );
      const v0 = await rowId(0);
      expect(v0).not.toBe(stored.id);
      expect(await rowId(0)).toBe(v0); // idempotent per (key, hash, version)
      expect(await rowId(BLUEPRINT_COMPILER_VERSION)).toBe(stored.id);
      expect((await store.findBlueprint(key, hash, 0))?.id).toBe(v0);
      expect((await rowsOf(key)).map((r) => r.compiler_version)).toEqual([0, BLUEPRINT_COMPILER_VERSION]);
    }, 240_000);

    it('WF-02: a stale (version 0) row at the same key and node versions is NOT linked: the next application compiles its own current row; a second one reuses it', async () => {
      const own = await seedBlueprintCatalog(`pm1${randomUUID().slice(0, 5)}`);
      const first = await buyer('m1-wf-1', own);
      const staleId = first.app.compiled_blueprint_id ?? '';
      // what a database compiled before the column existed holds: the migration backfills version 0
      adminSql(`UPDATE apps.compiled_blueprint SET compiler_version = 0 WHERE id = '${staleId}'`); // the app role cannot rewrite an artifact
      const second = await buyer('m1-wf-2', own);
      const currentId = second.app.compiled_blueprint_id ?? '';
      expect(currentId).not.toBe('');
      expect(currentId).not.toBe(staleId);
      const key = (
        await db()
          .selectFrom('apps.compiled_blueprint')
          .select('composite_key')
          .where('id', '=', currentId)
          .executeTakeFirstOrThrow()
      ).composite_key;
      expect((await rowsOf(key)).map((r) => [r.id, r.compiler_version])).toEqual(
        [
          [staleId, 0],
          [currentId, BLUEPRINT_COMPILER_VERSION],
        ].sort((a, b) => Number(a[1]) - Number(b[1])),
      );
      // control: a third application of the same key reuses the current row (still exactly two rows)
      const third = await buyer('m1-wf-3', own);
      expect(third.app.compiled_blueprint_id).toBe(currentId);
      expect(await rowsOf(key)).toHaveLength(2);
    }, 300_000);
  });

  // ---- M-2 + L-3 ---------------------------------------------------------------------------------------------
  describe('[TC-17 M-2] a re-driven older document never displaces a newer link', () => {
    async function scenario(tag: string, olderIsReDriven: boolean) {
      const { s, app } = await owner(tag);
      await passportOnly(app.id);
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      // the re-driven document: its effects never completed (old failure); the other one finished long ago
      const redriven = await seedDocument({
        applicantId: s.applicantId,
        slotId: slot,
        createdAgo: olderIsReDriven ? '2 hours' : '1 hour',
      });
      const settled = await seedDocument({
        applicantId: s.applicantId,
        slotId: slot,
        createdAgo: olderIsReDriven ? '1 hour' : '2 hours',
        effectsDone: true,
      });
      await sql`UPDATE apps.checklist_item SET status = 'VALIDATED', linked_document_id = ${settled}::uuid WHERE id = ${(await itemOf(app.id, 'PASSPORT')).id}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await h.runtime.vault.restartSweep();
      await waitFor(
        'the re-driven effects',
        async () => ((await effectsDone(redriven)) ? true : undefined),
        60_000,
      );
      return { app, redriven, settled };
    }

    it('the OLDER document is re-driven: the item stays linked to the NEWER one; its own effects are recorded', async () => {
      const { app, redriven, settled } = await scenario('m2-older', true);
      const item = await itemOf(app.id, 'PASSPORT');
      expect(item.linked_document_id).toBe(settled);
      expect(item.linked_document_id).not.toBe(redriven);
      expect(item.status).toBe('VALIDATED');
    }, 240_000);

    it('CONTROL: the NEWER document is the one re-driven: it is the latest valid document and takes the link', async () => {
      const { app, redriven } = await scenario('m2-newer', false);
      expect((await itemOf(app.id, 'PASSPORT')).linked_document_id).toBe(redriven);
    }, 240_000);
  });

  describe('[TC-17 reviewer L-3] the effects re-drive tells a READY application the lost run already moved', () => {
    it('the link committed READY and the run died: one sweep later the READY notice (dedupe notice:ready:{application}) went out; the closed sibling got none', async () => {
      const { s, app, sibling } = await owner('l3');
      await passportOnly(app.id);
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const doc = await seedDocument({ applicantId: s.applicantId, slotId: slot, createdAgo: '1 hour' });
      // the state the lost run left: item linked, application READY, document effects not recorded, no notice sent
      await sql`UPDATE apps.checklist_item SET status = 'VALIDATED', linked_document_id = ${doc}::uuid WHERE id = ${(await itemOf(app.id, 'PASSPORT')).id}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      expect(workflowStatus(`notice:ready:${app.id}`)).toBe('');
      await h.runtime.vault.restartSweep();
      await waitFor('the effects', async () => ((await effectsDone(doc)) ? true : undefined), 60_000);
      await waitFor(
        'the READY notice',
        () => (workflowStatus(`notice:ready:${app.id}`) === 'SUCCESS' ? true : undefined),
        60_000,
      );
      expect(workflowStatus(`notice:ready:${sibling.id}`)).toBe(''); // control: a closed application is not told
    }, 240_000);
  });

  // ---- M-3 + Q4 ----------------------------------------------------------------------------------------------
  describe('[TC-17 M-3] retention', () => {
    const W = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const FINAL_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    const ids = [W(1), W(2), W(3), FINAL_ID];
    /** Rows with chosen ids and no foreign keys (replica role): the batch order, not the data model, is under test. */
    const seedApplicant = (id: string, outcome: 'WAITLISTED' | 'ACCEPTED'): string =>
      [
        `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, decision_outcome, decided_at, priced_profile_version, priced_at) VALUES ('${id}', '${id}', '${id}', '${id}', 'p', '${id}', 's', 'DECISION_RECEIVED', '${outcome}', now(), 1, now())`,
        `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, effects_done_at) VALUES ('${id}', '${id}', '${id}', 'PASSPORT', 'doc/${id}/q', 100, 'application/pdf', '${sha(id)}', 'VALIDATED', 'doc/${id}/c', '{}', now())`,
      ].join('; ');
    const clean = (): void =>
      void adminSql(
        `SET session_replication_role = replica; DELETE FROM vault.document WHERE applicant_id IN (${ids.map((i) => `'${i}'`).join(',')}); DELETE FROM apps.application WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`,
      );
    const clocked = (id: string): boolean =>
      adminSql(`SELECT purge_after IS NOT NULL FROM vault.document WHERE id = '${id}'`) === 't';

    it('three WAITLISTED applicants (not final) with the lowest ids fill a batch of three: the FINAL applicant with the greatest id still gets its clock in that tick; control: the pre-fix SELECT returns the three waiters and not the final', async () => {
      const store = new KyselyDocumentStore(db(), testIds());
      await store.startRetentionClocks(100_000); // drain: every other unclocked applicant of the database is clocked or not final
      clean();
      try {
        adminSql(
          `SET session_replication_role = replica; ${ids.map((i) => seedApplicant(i, i === FINAL_ID ? 'ACCEPTED' : 'WAITLISTED')).join('; ')}`,
        );
        // MUTANT CONTROL: the selection of TC-15 (any DECISION_RECEIVED application, no order, no finality test) with the same limit
        const old = await sql<{ applicant_id: string }>`
          SELECT DISTINCT a.applicant_id FROM apps.application a
           WHERE a.status = 'DECISION_RECEIVED'
             AND EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = a.applicant_id AND d.purge_after IS NULL)
           ORDER BY a.applicant_id LIMIT 3`.execute(db());
        expect(old.rows.map((r) => r.applicant_id)).toEqual([W(1), W(2), W(3)]);
        expect(await store.startRetentionClocks(3)).toBe(1);
        expect(clocked(FINAL_ID)).toBe(true);
        for (const w of [W(1), W(2), W(3)]) expect(clocked(w)).toBe(false);
      } finally {
        clean();
      }
    }, 120_000);

    it('the reverse pass protects a live application even AFTER its clock expired: cleared, never purged; control: with no live application the same document is deleted by the backstop', async () => {
      const store = new KyselyDocumentStore(db(), testIds());
      const { s, app } = await owner('ret-live');
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const expired = await seedDocument({
        applicantId: s.applicantId,
        slotId: slot,
        createdAgo: '1 hour',
        purgeAfter: '1 day',
      });
      const blob = async () =>
        await db()
          .selectFrom('vault.document')
          .select(['clean_blob', 'purge_after'])
          .where('id', '=', expired)
          .executeTakeFirstOrThrow();
      // the application is live (COLLECTING_DOCS, a new purchase after the clock started)
      expect(await store.clearStaleRetentionClocks(500)).toBeGreaterThanOrEqual(1);
      expect((await blob()).purge_after).toBeNull();
      await store.purgeOverdue(500);
      expect((await blob()).clean_blob).not.toBeNull();

      // control: the application is closed, so nothing protects the expired clock: the documents are purged
      await sql`UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '1 day') WHERE id = ${expired}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await store.clearStaleRetentionClocks(500);
      expect((await blob()).purge_after).not.toBeNull();
      expect(await store.purgeOverdue(500)).toContain(expired);
      // the backstop deletes the row (architect ruling 6): nothing is left to protect or to relink
      expect(
        await db().selectFrom('vault.document').select('id').where('id', '=', expired).execute(),
      ).toEqual([]);
    }, 240_000);

    it('[L-5] a live application created AFTER the clear and BEFORE the purge protects the expired clock from BOTH deletes (purgeDue timer path, purgeOverdue backstop); control: no new application, both delete', async () => {
      const store = new KyselyDocumentStore(db(), testIds());
      const { s, app } = await owner('ret-l5');
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const expiredDoc = async (): Promise<{ id: string; epoch: number }> => {
        const id = await seedDocument({
          applicantId: s.applicantId,
          slotId: slot,
          createdAgo: '1 hour',
          purgeAfter: '1 day',
        });
        await sql`UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '1 day') WHERE id = ${id}::uuid`.execute(
          db(),
        );
        const r = await sql<{
          e: string;
        }>`SELECT extract(epoch FROM purge_after)::text AS e FROM vault.document WHERE id = ${id}::uuid`.execute(
          db(),
        );
        return { id, epoch: Number(r.rows[0]?.e) };
      };
      const exists = async (id: string): Promise<boolean> =>
        (await db().selectFrom('vault.document').select('id').where('id', '=', id).execute()).length === 1;
      const setStatus = (status: string) =>
        sql`UPDATE apps.application SET status = ${status} WHERE id = ${app.id}::uuid`.execute(db());

      // the clear pass ran while nothing was live; then a new application appears (a purchase) before the deletes run
      await setStatus('CANCELLED_INELIGIBLE');
      const a = await expiredDoc();
      const b = await expiredDoc();
      await store.clearStaleRetentionClocks(500);
      await setStatus('COLLECTING_DOCS');
      expect(await store.purgeDue(a.id, a.epoch)).toBe('STALE');
      expect(await store.purgeOverdue(500)).not.toContain(b.id);
      expect([await exists(a.id), await exists(b.id)]).toEqual([true, true]);

      // control: the application is closed again, so the very same two expired rows are deleted by their paths
      await setStatus('CANCELLED_INELIGIBLE');
      expect(await store.purgeDue(a.id, a.epoch)).toBe('PURGED');
      expect(await store.purgeOverdue(500)).toContain(b.id);
      expect([await exists(a.id), await exists(b.id)]).toEqual([false, false]);
    }, 240_000);
  });

  // ---- M-4 ---------------------------------------------------------------------------------------------------
  describe('[TC-17 M-4] a purged document is never relinked as VALIDATED', () => {
    async function withDocument(tag: string, held: boolean) {
      const s: Session = await c.buyer(`pm-${tag}`, {
        full_name_latin: 'Mammadov Elchin',
        dob: '1999-05-04',
      });
      await seedBuyerProfile(h, s.applicantId);
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const doc = await seedDocument({
        applicantId: s.applicantId,
        slotId: slot,
        createdAgo: '1 hour',
        held,
        effectsDone: true,
      });
      const placed = await c.placeOrder(s, [cat.item, filler.item]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
      const app = await waitFor('the application', async () => {
        const r = await db()
          .selectFrom('apps.application')
          .selectAll()
          .where('applicant_id', '=', s.applicantId)
          .where('program_id', '=', cat.item.program_id)
          .executeTakeFirst();
        return r !== undefined && r.status === 'COLLECTING_DOCS' ? r : undefined;
      });
      return { app, doc };
    }

    it("a VALIDATED passport whose blobs were purged: the new application's passport item stays MISSING and unlinked", async () => {
      const { app } = await withDocument('m4-purged', false);
      expect(await itemOf(app.id, 'PASSPORT')).toMatchObject({ status: 'MISSING', linked_document_id: null });
    }, 240_000);

    it('CONTROL: the same passport with its blobs still held is auto-linked (the relink works at all)', async () => {
      const { app, doc } = await withDocument('m4-held', true);
      expect(await itemOf(app.id, 'PASSPORT')).toMatchObject({
        status: 'VALIDATED',
        linked_document_id: doc,
      });
    }, 240_000);
  });

  // ---- L-B ---------------------------------------------------------------------------------------------------
  describe('[TC-17 L-B] the dev routes do not exist unless devEndpoints', () => {
    const calls = { timers: 0, drained: 0, sweeps: 0 };
    const clock = {
      commerce: {
        dueTimers: {
          runDueTimersNow: () => ((calls.timers += 1), Promise.resolve({ claimed: 0, fired: 0, failed: 0 })),
        },
        driver: { drainOnce: () => ((calls.drained += 1), Promise.resolve(0)) },
      },
      sweep: () => ((calls.sweeps += 1), Promise.resolve({})),
    };
    const specs = () => [...clockDevRoutes(clock), ...stripeFakeDevRoutes(h.runtime.adapters.stripeFake)];
    const probe = (dev: boolean) => buildApp({ ...h.runtime, devEndpoints: dev, devRoutes: specs() }).app;
    const concrete = (path: string): string => path.replace(':id', 'pi_fake_000000000000000000000000');

    it('every dev route (time-travel, sweep, stripe confirm, stripe event) answers 404 with devEndpoints false and runs nothing', async () => {
      const prod = probe(false);
      expect(specs().map((r) => r.path)).toEqual([
        '/api/v1/dev/time-travel',
        '/api/v1/dev/sweep',
        '/api/v1/dev/stripe/payment-intents/:id/confirm',
        '/api/v1/dev/stripe/payment-intents/:id/event',
      ]);
      for (const r of specs()) {
        const res = await prod.request(concrete(r.path), {
          method: r.method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hours: 1, outcome: 'succeeded', type: 'payment_intent.succeeded' }),
        });
        expect(res.status, r.path).toBe(404);
      }
      expect(calls).toEqual({ timers: 0, drained: 0, sweeps: 0 });
      expect((await prod.request('/healthz')).status).toBe(200);
    });

    it('CONTROL: with devEndpoints true the same routes exist (time-travel and sweep run their handlers; the stripe routes refuse an empty body with 400, not 404)', async () => {
      const dev = probe(true);
      const post = (path: string, body: unknown) =>
        dev.request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await post('/api/v1/dev/time-travel', { hours: 1 })).status).toBe(200);
      expect((await post('/api/v1/dev/sweep', {})).status).toBe(200);
      expect(calls).toEqual({ timers: 1, drained: 1, sweeps: 1 });
      for (const path of ['confirm', 'event'])
        expect((await post(concrete(`/api/v1/dev/stripe/payment-intents/:id/${path}`), {})).status).toBe(400);
    });
  });
});
