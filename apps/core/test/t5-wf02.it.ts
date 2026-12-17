import { toUuid, toWikiNodeRef } from '../src/durable/durable-types.js';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadCoreConfig } from '@prometheus/config/dev';
import { renderCopy } from '@prometheus/copy';
import { adminSql } from '@prometheus/db/testing';
import { canonicalJson, createUuidV7Generator, sha256Hex, systemClock } from '@prometheus/kernel';
import {
  BlueprintResolver,
  KyselyBlueprintStore,
  KyselyBlueprintWiki,
  type DurableIo,
  type EnterScenarioAResult,
} from '../src/modules/apps/index.js';
import { launchCoreDurable, shutdownCoreDurable } from '../src/durable/dbos.js';
import { KyselyMaterialBaselineReader, KyselyResolutionEvents } from '../src/modules/commerce/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { PERF_GATE, assertQuietHost } from './support/perf-gate.js';
import { captureEvents } from './support/voice-it.js';
import {
  SEASON,
  seedBlueprintCatalog,
  seedBuyerProfile,
  setNodeDepth,
  waitFor,
  workflowDebug,
  workflowStatus,
  type BlueprintCatalog,
  type BlueprintCatalogOptions,
} from './support/blueprint-it.js';

/**
 * [T5-G4][ENG-T5 4.1][TECH_CONSULT-9 H4,M1,M12][TECH_CONSULT-10 M-3][TECH_CONSULT-11 Q3,Q5,MEDIUM-1] WF-02 `ResolveBlueprint`
 * against the REAL durable runtime (DBOS), real Postgres, real Mailpit and the real money port: a DEEP_VERIFIED Wiki hit
 * compiles without a model; a cold node waits on the curator's inbox; a QUARANTINED node and every stale Scenario A answer
 * leave the application in a defined state; the frozen snapshot, not the live profile, decides.
 */
describe('[T5-G4][WF-02] Blueprint Compiler', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;

  beforeAll(async () => {
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          stallAfterMs: 6_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
        },
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
    // the [P4] test relaunches the engine under a NEWER application version; left in `dbos_core.application_versions` it would make the
    // version every LATER file launches with "not the latest" for the rest of the run (an order-dependent break of workflow-driven ITs:
    // vitest runs previously failed files first). The bump is this file's own state: remove it.
    adminSql(`DELETE FROM dbos_core.application_versions WHERE version_name = 'core-wf-epoch-p4-bump'`);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ---- helpers -----------------------------------------------------------------------------------------------
  const appOf = (applicantId: string) =>
    db().selectFrom('apps.application').selectAll().where('applicant_id', '=', applicantId).execute();
  /** Every order also buys a DEEP_VERIFIED filler (the first order needs 2 applications / EUR 115); a test follows ONE application. */
  const focus = new Map<string, string>();
  const oneApp = async (applicantId: string) => {
    const program = focus.get(applicantId);
    const rows = (await appOf(applicantId)).filter((r) => program === undefined || r.program_id === program);
    if (rows.length !== 1 || rows[0] === undefined)
      throw new Error(`expected 1 focus application, got ${rows.length}`);
    return rows[0];
  };
  const leaves = async (applicantId: string, from = 'PAID_RESOLVING_REQ') =>
    waitFor('WF-02 to settle the application', async () => {
      const a = await oneApp(applicantId);
      return a.status !== from ? a : undefined;
    });
  const itemOf = (id: string) =>
    db().selectFrom('commerce.order_item').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const timers = (targetId: string) =>
    db()
      .selectFrom('apps.due_timer')
      .select(['id', 'kind', 'run_at', 'dedupe_key', 'fired_at', 'cancelled_at'])
      .where('target_id', '=', targetId)
      .execute();
  /** Mails delivered to `to` (optionally only those whose subject contains `subject`). */
  const mailCount = async (to: string, subject?: string): Promise<number> => {
    // notices go through msg.outbox now: run the dispatcher like the 60 s sweep does before reading the inbox
    for (let i = 0; i < 5 && (await h.runtime.msg.dispatcher.runOnce()).length > 0; i += 1);
    const url = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
    const res = await fetch(`${url}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}&limit=200`);
    const { messages } = (await res.json()) as { messages: Array<{ Subject: string }> };
    return subject === undefined
      ? messages.length
      : messages.filter((m) => m.Subject.includes(subject)).length;
  };
  const scenarioSubject = async (catalog: BlueprintCatalog): Promise<string> => {
    const uni = await db()
      .selectFrom('wiki.university')
      .select('name_en')
      .where('id', '=', catalog.universityId)
      .executeTakeFirstOrThrow();
    return renderCopy('en', 'scenario_a.title', { university_name: uni.name_en }, { escape: 'none' });
  };
  const emailOf = async (applicantId: string): Promise<string> =>
    (
      await db()
        .selectFrom('identity.applicant')
        .select('personal_email')
        .where('id', '=', applicantId)
        .executeTakeFirstOrThrow()
    ).personal_email ?? '';
  const ledgerRows = (): number => Number(adminSql('SELECT count(*) FROM econ.ai_usage_ledger'));

  /** A buyer with the GE-diploma profile who pays one order for `catalog` items. */
  const pay = async (tag: string, catalogs: readonly BlueprintCatalog[], profile?: { gpa?: number }) => {
    const s: Session = await c.buyer(tag);
    await seedBuyerProfile(h, s.applicantId, profile ?? {});
    const first = catalogs[0];
    if (first !== undefined) focus.set(s.applicantId, first.item.program_id);
    const all = catalogs.length >= 2 ? catalogs : [...catalogs, await seed('fil')];
    const placed = await c.placeOrder(
      s,
      all.map((k) => k.item),
    );
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    return { s, orderId: placed.orderId };
  };
  const seed = (tag: string, o?: BlueprintCatalogOptions) =>
    seedBlueprintCatalog(`${tag}${randomUUID().slice(0, 4)}`, o);

  // ---- hit ----------------------------------------------------------------------------------------------------
  it('a DEEP_VERIFIED hit compiles the blueprint with zero model rows: versions hash, composite key, checklist, slot groups, portal, 3 deadline timers, one notice', async () => {
    const cat = await seed('hit', { housing: 'DEEP_VERIFIED' });
    const ledgerBefore = ledgerRows();
    const { s, orderId } = await pay('wf02-hit', [cat]);
    const app = await leaves(s.applicantId);
    expect(app.status).toBe('COLLECTING_DOCS'); // two mandatory documents are still open
    expect(app.eligibility_verdict).toBe('ELIGIBLE');
    expect(app.blueprint_attempt).toBe(1);
    expect(ledgerRows()).toBe(ledgerBefore);
    await waitFor('the workflow to finish', () => workflowStatus(`blueprint:${app.id}:1`) === 'SUCCESS');

    const bp = await db()
      .selectFrom('apps.compiled_blueprint')
      .selectAll()
      .where('id', '=', app.compiled_blueprint_id ?? '')
      .executeTakeFirstOrThrow();
    const versions = bp.wiki_versions_json as Record<string, number>;
    expect(Object.keys(versions).sort()).toEqual(
      [
        'COUNTRY:TR:2027-FALL',
        `CITY:${cat.cityId}`,
        'ORIGIN_EQUIVALENCY:TR:AZ:GE:CIS_11YR_ATTESTAT:2027-FALL',
        `UNIVERSITY:${cat.universityId}`,
        `HOUSING:${cat.universityId}:2026-2027`,
        `PROGRAM_SPEC:${cat.specKey}`,
      ].sort(),
    );
    expect(bp.wiki_versions_hash).toBe(sha256Hex(canonicalJson(versions)));
    expect(bp.composite_key).toBe(`${SEASON}:${cat.item.program_id}:AZ:GE:CIS_11YR_ATTESTAT`);
    expect(JSON.stringify(bp.payload_json)).not.toMatch(/dob|birth|full_name|@/i);

    const items = await db()
      .selectFrom('apps.checklist_item')
      .select(['requirement_code', 'is_mandatory', 'status', 'slot_group_id'])
      .where('application_id', '=', app.id)
      .orderBy('requirement_code')
      .execute();
    expect(items.map((i) => [i.requirement_code, i.is_mandatory, i.status])).toEqual([
      ['MOTIVATION_LETTER', false, 'MISSING'],
      ['PASSPORT', true, 'MISSING'],
      ['TRANSCRIPT_OF_RECORDS', true, 'MISSING'],
    ]);
    const passport = await db()
      .selectFrom('apps.slot_group')
      .select('strictest_constraints_json')
      .where('applicant_id', '=', s.applicantId)
      .where('requirement_code', '=', 'PASSPORT')
      .executeTakeFirstOrThrow();
    expect(passport.strictest_constraints_json).toEqual({ max_mb: 5, formats: ['PDF', 'JPEG'] });

    // M5: portal data of the university, copied once
    expect(app.portal_url).toBe('https://portal.example.edu.tr/apply');
    expect(app.sends_email_notifications).toBe(false);
    const close = Date.parse('2027-07-15T21:59:00Z');
    expect(app.official_deadline_at?.getTime()).toBe(close);
    const t = await timers(app.id);
    expect(t.map((x) => [x.kind, x.run_at.getTime() - close]).sort()).toEqual(
      [
        ['APP_DEADLINE', 0],
        ['DEADLINE_14D', -14 * 86_400_000],
        ['DEADLINE_72H', -3 * 86_400_000],
      ].sort(),
    );
    // consolidated unlock notice: exactly one workflow for the order, the mail went out once
    await waitFor(
      'the consolidated notice',
      () => workflowStatus(`notice:blueprint:${orderId}`) === 'SUCCESS',
    );
    expect(await mailCount(await emailOf(s.applicantId))).toBeGreaterThanOrEqual(1);
  });

  it('[<=38ms] a warm Wiki hit resolves with zero econ.ai_usage_ledger rows; under PERF_GATE=1 on a quiet host in at most 38 ms (min of 5 batch p95s <= 38 ms; max batch p95 <= 50 ms; 5 batches of 40 warm runs, Valkey excluded)', async () => {
    const cat = await seed('perf');
    const { s, orderId } = await pay('wf02-perf', [cat]);
    const app = await leaves(s.applicantId);
    // TC-26 section 4: the order's OWN background workflows (the filler application's WF-02, the consolidated WF-07 notice) are still running when the
    // focus application leaves PAID_RESOLVING_REQ; they share the pool and the CPU with the timed loop. Await their terminal state first (this test
    // started them, so waiting is legitimate under TC-24). Measured A/B against the pre-M-A1 base on the same host: the residual variance is the host's.
    const ownWorkflows = (
      await db().selectFrom('apps.application').select('id').where('order_id', '=', orderId).execute()
    ).map((a) => `blueprint:${a.id}:%`);
    await waitFor(
      "the order's own workflows to finish",
      () =>
        adminSql(
          `SELECT count(*) FROM dbos_core.workflow_status WHERE status IN ('PENDING','ENQUEUED')
             AND (workflow_uuid = 'notice:blueprint:${orderId}' OR workflow_uuid LIKE ANY (ARRAY[${ownWorkflows.map((w) => `'${w}'`).join(',')}]))`,
        ) === '0',
      60_000,
    );
    const ids = createUuidV7Generator(systemClock);
    const log = (): void => undefined;
    const resolver = new BlueprintResolver({
      wiki: new KyselyBlueprintWiki(db()),
      store: new KyselyBlueprintStore(db(), ids, () => new Date(), log),
      ineligibility: h.runtime.commerce.ineligibility,
      notices: { send: () => Promise.resolve() },
      baselines: new KyselyMaterialBaselineReader(db()),
      events: new KyselyResolutionEvents(db()),
      incidents: new TicketIncidentSink(db(), ids),
      now: () => new Date(),
      log,
    });
    const io: DurableIo = { step: (_n, fn, ..._durable) => fn(), sleep: () => Promise.resolve() };
    const ledgerBefore = ledgerRows();
    // default run: behaviour only (every warm run resolves to COLLECTING_DOCS and writes no AI ledger row); the 38 ms / 50 ms bounds are asserted under PERF_GATE=1 on a quiet host only (review MC2A M-8)
    if (PERF_GATE) await assertQuietHost(() => sql`SELECT 1`.execute(db()));
    const WARMUP_RUNS = 5; // untimed, same warm state: batches follow without flushes (TC-24 3)
    const BATCHES = PERF_GATE ? 5 : 1;
    const BATCH_SIZE = PERF_GATE ? 40 : 8;
    const runs: number[] = [];
    for (let i = 0; i < WARMUP_RUNS + BATCHES * BATCH_SIZE; i += 1) {
      await sql`DELETE FROM apps.checklist_item WHERE application_id = ${app.id}::uuid`.execute(db());
      await sql`UPDATE apps.application SET status = 'PAID_RESOLVING_REQ' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      const t0 = performance.now();
      const outcome = await resolver.resolve(io, toUuid(app.id));
      runs.push(performance.now() - t0);
      expect(outcome).toBe('COLLECTING_DOCS');
    }
    const quantile = (sorted: number[], q: number): number =>
      sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? NaN;
    // TC-24: noise is additive, so a real regression raises every batch including the minimum (gate = min of 5 batch p95s); the max
    // batch p95 is the tail guard against a partial regression the minimum would hide (lock/pool contention, GC cliff)
    const batches = Array.from({ length: BATCHES }, (_, n) =>
      runs.slice(WARMUP_RUNS + n * BATCH_SIZE, WARMUP_RUNS + (n + 1) * BATCH_SIZE).sort((a, c) => a - c),
    );
    const batchP95 = batches.map((b) => quantile(b, 0.95));
    const gateMin = Math.min(...batchP95);
    const maxBatch = Math.max(...batchP95);
    const maxSample = Math.max(...runs.slice(WARMUP_RUNS));
    console.log(
      JSON.stringify({
        measurement: 'wf02-warm-hit',
        batch_p95_ms: batchP95.map((x) => +x.toFixed(2)),
        gate_min_p95_ms: +gateMin.toFixed(2),
        max_batch_p95_ms: +maxBatch.toFixed(2),
        max_sample_ms: +maxSample.toFixed(2),
      }),
    );
    if (PERF_GATE) {
      expect(gateMin).toBeLessThanOrEqual(38); // TC-18 1.5 / TC-24 1: 1.5 x the T5 measurement (25.65 ms); a miss on a quiet machine is a real regression for the architect, never widened locally
      expect(maxBatch).toBeLessThanOrEqual(50); // TC-24 2: tail guard, not retryable
    }
    expect(ledgerRows()).toBe(ledgerBefore);
  }, 120_000);

  it('[TC-22 TQ3] requestVerify: a current node version leaves ONE inbox row keyed by the node KEY (not the id); a stale version leaves none', async () => {
    const cat = await seed('tq3');
    const { s } = await pay('wf02-tq3', [cat]);
    const app = await leaves(s.applicantId);
    const ids = createUuidV7Generator(systemClock);
    const wiki = new KyselyBlueprintWiki(db());
    const store = new KyselyBlueprintStore(
      db(),
      ids,
      () => new Date(),
      () => undefined,
    );
    const facts = await store.loadFacts(toUuid(app.id));
    if (facts === null) throw new Error('the paid application has facts');
    const specRef = (await wiki.resolveRefs(facts)).refs.find((r) => r.layer === 'PROGRAM_SPEC');
    if (specRef === undefined) throw new Error('the seeded programme has a spec node');
    const rowsOf = () =>
      db().selectFrom('apps.wiki_verify_request').selectAll().where('node_key', '=', cat.specKey).execute();
    expect(await rowsOf()).toHaveLength(0); // DEEP_VERIFIED: nothing was requested while resolving
    const durable = {
      layer: specRef.layer,
      nodeId: toWikiNodeRef(specRef.layer, specRef.nodeId),
      depth: specRef.depth,
    };
    // the node moved on while WF-02 waited: the durable ref carries an older version
    await wiki.requestVerify(facts, [{ ...durable, version: specRef.version - 1 }]);
    expect(await rowsOf()).toHaveLength(0);
    // control: the same ref at the CURRENT version inserts (so the empty result above is the version filter, not a broken insert)
    await wiki.requestVerify(facts, [{ ...durable, version: specRef.version }]);
    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      layer: 'PROGRAM_SPEC',
      node_key: cat.specKey,
      expected_version: specRef.version,
    });
    expect(rows[0]?.node_key).not.toBe(specRef.nodeId);
  }, 60_000);

  // ---- dedupe -------------------------------------------------------------------------------------------------
  it('two applications of one order merge into shared slot groups (strictest limits), auto-link a validated document and downgrade it when a later application tightens the limits; one notice for the order', async () => {
    const a = await seed('dd-a');
    const b = await seed('dd-b', {
      documentStages: {
        stage_1: [
          { code: 'PASSPORT', mandatory: true, constraints: { max_mb: 3, formats: ['PDF'] } },
          { code: 'TRANSCRIPT_OF_RECORDS', mandatory: true },
        ],
      },
    });
    const s: Session = await c.buyer('wf02-dedupe');
    await seedBuyerProfile(h, s.applicantId);
    focus.set(s.applicantId, a.item.program_id);
    const first = await c.placeOrder(s, [a.item, (await seed('dd-fa')).item]);
    expect(await c.payStatus(first.intentId)).toBe('PAID');
    const appA = await leaves(s.applicantId);
    // the applicant already holds a VALIDATED 4 MB passport scan and a 1 MB transcript
    const group = async (code: string) =>
      db()
        .selectFrom('apps.slot_group')
        .select(['id', 'strictest_constraints_json'])
        .where('applicant_id', '=', s.applicantId)
        .where('requirement_code', '=', code)
        .executeTakeFirstOrThrow();
    const doc = async (code: string, bytes: number) => {
      const g = await group(code);
      const id = randomUUID();
      await db()
        .insertInto('vault.document')
        .values({
          id,
          applicant_id: s.applicantId,
          slot_group_id: g.id,
          document_type: code,
          size_bytes: bytes,
          mime: 'application/pdf',
          validation_status: 'VALIDATED',
          clean_blob: `doc/${id}/c`, // a held document: a purged one is never relinked (TC-17 M-4)
          report_json: JSON.stringify({ pages: 2 }),
        })
        .execute();
      await db()
        .updateTable('apps.checklist_item')
        .set({ status: 'VALIDATED', linked_document_id: id })
        .where('application_id', '=', appA.id)
        .where('requirement_code', '=', code)
        .execute();
      return id;
    };
    const passportDoc = await doc('PASSPORT', 4 * 1_048_576);
    await doc('TRANSCRIPT_OF_RECORDS', 1_048_576);
    expect((await oneApp(s.applicantId)).status).toBe('COLLECTING_DOCS');

    const second = await c.placeOrder(s, [b.item, (await seed('dd-fb')).item]);
    expect(await c.payStatus(second.intentId)).toBe('PAID');
    const all = await waitFor('all four applications resolved', async () => {
      const rows = await appOf(s.applicantId);
      return rows.length === 4 && rows.every((r) => r.status !== 'PAID_RESOLVING_REQ') ? rows : undefined;
    });
    const appB = all.find((r) => r.program_id === b.item.program_id);
    if (appB === undefined) throw new Error('second application missing');

    // one slot group per requirement; the tighter passport limits (3 MB, PDF only) win
    const groups = await db()
      .selectFrom('apps.slot_group')
      .select(['requirement_code', 'strictest_constraints_json'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    expect(groups.map((g) => g.requirement_code).sort()).toEqual([
      'MOTIVATION_LETTER',
      'PASSPORT',
      'TRANSCRIPT_OF_RECORDS',
    ]);
    expect((await group('PASSPORT')).strictest_constraints_json).toEqual({ max_mb: 3, formats: ['PDF'] });
    const items = await db()
      .selectFrom('apps.checklist_item')
      .select(['application_id', 'requirement_code', 'status', 'linked_document_id'])
      .where('application_id', 'in', [appA.id, appB.id])
      .execute();
    const at = (app: string, code: string) =>
      items.find((i) => i.application_id === app && i.requirement_code === code);
    // the 4 MB passport no longer fits anywhere: BOTH applications' items are NEEDS_REVISION (app A was validated before)
    expect(at(appA.id, 'PASSPORT')).toMatchObject({
      status: 'NEEDS_REVISION',
      linked_document_id: passportDoc,
    });
    expect(at(appB.id, 'PASSPORT')).toMatchObject({
      status: 'NEEDS_REVISION',
      linked_document_id: passportDoc,
    });
    // the transcript fits both: validated for app A, auto-linked and VALIDATED for app B
    expect(at(appA.id, 'TRANSCRIPT_OF_RECORDS')?.status).toBe('VALIDATED');
    expect(at(appB.id, 'TRANSCRIPT_OF_RECORDS')).toMatchObject({ status: 'VALIDATED' });
    expect(at(appB.id, 'TRANSCRIPT_OF_RECORDS')?.linked_document_id).toBe(
      at(appA.id, 'TRANSCRIPT_OF_RECORDS')?.linked_document_id,
    );
    // each order gets its notice; the second order is one application, so exactly one consolidated notice for it
    await waitFor(
      'second order notice',
      () => workflowStatus(`notice:blueprint:${second.orderId}`) === 'SUCCESS',
    );
  }, 90_000);

  it('four sibling applications of one order apply concurrently without deadlock: one slot group per requirement, four items each, ONE notice', async () => {
    const cats = await Promise.all(['sb-a', 'sb-b', 'sb-c', 'sb-d'].map((t) => seed(t)));
    const { s, orderId } = await pay('wf02-siblings', cats);
    const apps = await waitFor('four applications resolved', async () => {
      const rows = await appOf(s.applicantId);
      return rows.length === 4 && rows.every((r) => r.status !== 'PAID_RESOLVING_REQ') ? rows : undefined;
    });
    expect(apps.map((a) => a.status)).toEqual([
      'COLLECTING_DOCS',
      'COLLECTING_DOCS',
      'COLLECTING_DOCS',
      'COLLECTING_DOCS',
    ]);
    const groups = await db()
      .selectFrom('apps.slot_group')
      .select(['id', 'requirement_code'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    expect(groups.map((g) => g.requirement_code).sort()).toEqual([
      'MOTIVATION_LETTER',
      'PASSPORT',
      'TRANSCRIPT_OF_RECORDS',
    ]);
    for (const g of groups) {
      const n = await db()
        .selectFrom('apps.checklist_item')
        .select(({ fn }) => fn.countAll<string>().as('n'))
        .where('slot_group_id', '=', g.id)
        .executeTakeFirstOrThrow();
      expect(Number(n.n)).toBe(4);
    }
    await waitFor(
      'the single consolidated notice',
      () => workflowStatus(`notice:blueprint:${orderId}`) === 'SUCCESS',
    );
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid LIKE 'notice:blueprint:%' AND workflow_uuid LIKE '%${orderId}%'`,
        ),
      ),
    ).toBe(1);
  }, 60_000);

  // ---- cold / quarantine ---------------------------------------------------------------------------------------
  it('a cold BASELINE node leaves ONE inbox row per node version (two buyers), arms the 3-minute timer, waits, then compiles once the curator promotes it; the timer is cancelled', async () => {
    const cat = await seed('cold', { spec: 'BASELINE' });
    const one = await pay('wf02-cold-1', [cat]);
    const two = await pay('wf02-cold-2', [cat]);
    const rows = await db()
      .selectFrom('apps.wiki_verify_request')
      .selectAll()
      .where('node_key', '=', cat.specKey)
      .execute();
    expect(rows).toHaveLength(1); // single-flight starts at the inbox: two buyers, one request
    expect(rows[0]).toMatchObject({ layer: 'PROGRAM_SPEC', season: SEASON, expected_version: 1 });
    expect(JSON.stringify(rows)).not.toMatch(/applicant|application_id/i);
    const a1 = await oneApp(one.s.applicantId);
    const a2 = await oneApp(two.s.applicantId);
    expect([a1.status, a2.status]).toEqual(['PAID_RESOLVING_REQ', 'PAID_RESOLVING_REQ']);
    for (const o of [one.orderId, two.orderId]) {
      // the workflow arms its timer a moment AFTER the payment commits (the application row exists first): a read right after `pay` loses that race on a loaded host
      const t = await waitFor(`the consolidation timer of order ${o}`, () =>
        db()
          .selectFrom('apps.due_timer')
          .select(['kind', 'run_at'])
          .where('dedupe_key', '=', `blueprint-consolidate:${o}`)
          .executeTakeFirst(),
      );
      expect(t.kind).toBe('BLUEPRINT_CONSOLIDATE_3M');
      expect(t.run_at.getTime() - Date.now()).toBeGreaterThan(150_000);
      expect(t.run_at.getTime() - Date.now()).toBeLessThanOrEqual(185_000);
    }
    // control: the primary key (layer, node, season, version) refuses a second row for the same node version
    await expect(
      sql`INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version) VALUES ('PROGRAM_SPEC', ${cat.specKey}, ${SEASON}, 1)`.execute(
        db(),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED'); // what WF-03 would commit
    expect((await leaves(one.s.applicantId)).status).toBe('COLLECTING_DOCS');
    expect((await leaves(two.s.applicantId)).status).toBe('COLLECTING_DOCS');
    await waitFor('the workflow to finish', () => workflowStatus(`blueprint:${a1.id}:1`) === 'SUCCESS');
    // the blueprint was compiled at the node version WF-03 committed (never at the BASELINE one)
    const bp = await db()
      .selectFrom('apps.compiled_blueprint')
      .select('wiki_versions_json')
      .where('id', '=', (await oneApp(one.s.applicantId)).compiled_blueprint_id ?? '')
      .executeTakeFirstOrThrow();
    expect((bp.wiki_versions_json as Record<string, number>)[`PROGRAM_SPEC:${cat.specKey}`]).toBe(2);
    await waitFor('timer cancelled by the last settled sibling', async () => {
      const t = await db()
        .selectFrom('apps.due_timer')
        .select('cancelled_at')
        .where('dedupe_key', '=', `blueprint-consolidate:${one.orderId}`)
        .executeTakeFirstOrThrow();
      return t.cancelled_at !== null ? true : undefined;
    });
  }, 90_000);

  it('the 3-minute timer fires first: ONE notice for the applications that are ready, nothing for the one still waiting', async () => {
    const slow = await seed('t3m', { spec: 'BASELINE' });
    const fast = await seed('t3f');
    const { s, orderId } = await pay('wf02-t3m', [fast, slow]);
    const apps = await waitFor('the fast application', async () => {
      const rows = await appOf(s.applicantId);
      return rows.some((r) => r.status === 'COLLECTING_DOCS') ? rows : undefined;
    });
    expect(apps.filter((r) => r.status === 'PAID_RESOLVING_REQ')).toHaveLength(1);
    const before = await mailCount(await emailOf(s.applicantId));
    await h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + 4 * 60_000));
    await waitFor(
      'the consolidated notice',
      () => workflowStatus(`notice:blueprint:${orderId}`) === 'SUCCESS',
    );
    expect(await mailCount(await emailOf(s.applicantId))).toBe(before + 1);
    // the late application is told individually (dedupe notice:blueprint:{application_id}) when it settles
    await setNodeDepth('wiki.program_season_spec', { id: slow.specId }, 'DEEP_VERIFIED');
    const late = await waitFor('the slow application', async () => {
      const rows = await appOf(s.applicantId);
      return rows.every((r) => r.status !== 'PAID_RESOLVING_REQ') ? rows : undefined;
    });
    const slowApp = late.find((r) => r.program_id === slow.item.program_id);
    await waitFor(
      'the individual notice',
      () => workflowStatus(`notice:blueprint:${slowApp?.id ?? ''}`) === 'SUCCESS',
    );
    expect(await mailCount(await emailOf(s.applicantId))).toBe(before + 2);
  }, 90_000);

  it('a node that never gets verified stalls after the deadline: OPS_REVIEW_REQ + one P1 WIKI_VERIFY_STALLED (no compile, no model)', async () => {
    const cat = await seed('stall', { spec: 'BASELINE' });
    const events = captureEvents();
    try {
      const { s } = await pay('wf02-stall', [cat]);
      const app = await waitFor(
        'the stall',
        async () => {
          const a = await oneApp(s.applicantId);
          return a.status === 'OPS_REVIEW_REQ' ? a : undefined;
        },
        15_000,
      );
      expect(app.compiled_blueprint_id).toBeNull();
      expect(events.named('WIKI_VERIFY_STALLED')).toHaveLength(1);
    } finally {
      events.restore();
    }
  }, 40_000);

  it('a QUARANTINED node routes ONLY its own application to OPS_REVIEW_REQ with one P1; the sibling application of the same order resolves', async () => {
    const bad = await seed('q-bad', { university: 'QUARANTINED' });
    const good = await seed('q-good');
    const events = captureEvents();
    try {
      const { s } = await pay('wf02-quarantine', [bad, good]);
      const rows = await waitFor('both settled', async () => {
        const r = await appOf(s.applicantId);
        return r.length === 2 && r.every((x) => x.status !== 'PAID_RESOLVING_REQ') ? r : undefined;
      });
      expect(rows.find((r) => r.program_id === bad.item.program_id)?.status).toBe('OPS_REVIEW_REQ');
      expect(rows.find((r) => r.program_id === good.item.program_id)?.status).toBe('COLLECTING_DOCS');
      const blocked = events.named('WIKI_QUARANTINE_BLUEPRINT_BLOCKED');
      expect(blocked).toHaveLength(1);
      expect(blocked[0]).toMatchObject({ layer: 'UNIVERSITY', nodeId: bad.universityId });
    } finally {
      events.restore();
    }
  }, 40_000);

  it('a required node that does not exist at all (no origin rule for the diploma) is OPS_REVIEW_REQ + P1 BLUEPRINT_NODE_MISSING, not a wait', async () => {
    const cat = await seed('missing');
    const s: Session = await c.buyer('wf02-missing');
    await sql`INSERT INTO intake.academic_profile
        (applicant_id, diploma_country, diploma_type, years_of_schooling, diploma_status, prior_instruction_language,
         prior_field_code, gpa_normalized_100, target_degree, target_season, annual_budget_eur, completeness_pct)
      VALUES (${s.applicantId}::uuid, 'MD', 'CIS_11YR_ATTESTAT', 11, 'ISSUED', 'az', 'STEM_QRUP_1', 85, 'BACHELOR', '2027-FALL', 9000, 100)`.execute(
      db(),
    );
    const events = captureEvents();
    try {
      focus.set(s.applicantId, cat.item.program_id);
      const placed = await c.placeOrder(s, [cat.item, (await seed('mfl')).item]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
      expect((await leaves(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
      await waitFor('both applications to settle', async () =>
        (await appOf(s.applicantId)).every((r) => r.status !== 'PAID_RESOLVING_REQ') ? true : undefined,
      );
      // the P1 is logged AFTER the status commit of its application, so a settled status does not yet mean the event is out: wait for it
      await waitFor('both BLUEPRINT_NODE_MISSING events', () =>
        events.named('BLUEPRINT_NODE_MISSING').length >= 2 ? true : undefined,
      );
      const missing = events.named('BLUEPRINT_NODE_MISSING');
      expect(missing).toHaveLength(2); // one per application (the filler has no GE-diploma rule either)
      expect(missing[0]).toMatchObject({ layers: ['ORIGIN_EQUIVALENCY'] });
    } finally {
      events.restore();
    }
  }, 40_000);

  // ---- INELIGIBLE / Scenario A ----------------------------------------------------------------------------------
  it('INELIGIBLE against the FROZEN snapshot: CREDITED_INELIGIBLE, choice pending, a 48 h reminder timer, reasons recorded; a later profile edit changes nothing; the reminder runs as WF-07 and mails once', async () => {
    const cat = await seed('inel', { spec: 'BASELINE', minGpa100: 95 });
    const { s } = await pay('wf02-inel', [cat], { gpa: 85 });
    const frozen = (await oneApp(s.applicantId)).matched_profile_snapshot_json as Record<string, unknown>;
    expect(Number(frozen['gpa_normalized_100'])).toBe(85);
    // the live profile is edited AFTER payment (a stronger GPA, a newer version): the verdict must not follow it
    await sql`UPDATE intake.academic_profile SET gpa_normalized_100 = 99, profile_version = profile_version + 1 WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
    const app = await leaves(s.applicantId);
    expect(app).toMatchObject({ status: 'CANCELLED_INELIGIBLE', eligibility_verdict: 'INELIGIBLE' });
    expect(app.eligibility_reasons_json).toEqual(['GPA_BELOW_MIN']);
    expect(app.matched_profile_snapshot_json).toEqual(frozen);
    const item = await itemOf(app.order_item_id);
    expect(item).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true });
    const reminder = (await timers(item.id)).find((t) => t.kind === 'SCENARIO_A_REMINDER_48H');
    expect(reminder).toBeDefined();
    expect((reminder?.run_at.getTime() ?? 0) - Date.now()).toBeGreaterThan(47 * 3_600_000);
    // [MEDIUM-2] the choice notice goes out at entry (one send under notice:scenario-a:{item}); settle it before counting the reminder's
    await waitFor(
      'the immediate choice notice',
      () => workflowStatus(`notice:scenario-a:${item.id}`) === 'SUCCESS',
    );

    const email = await emailOf(s.applicantId);
    const subject = await scenarioSubject(cat);
    const before = await mailCount(email, subject);
    await h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + 49 * 3_600_000));
    await waitFor('WF-07', () => workflowStatus(`wf07:${item.id}:${reminder?.id ?? ''}`) === 'SUCCESS');
    expect(await mailCount(email, subject)).toBe(before + 1);
    const name = await db()
      .selectFrom('wiki.university')
      .select('name_en')
      .where('id', '=', cat.universityId)
      .executeTakeFirstOrThrow();
    const mail = (await (
      await fetch(
        `${process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025'}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}&limit=1`,
      )
    ).json()) as { messages: Array<{ Subject: string }> };
    expect(mail.messages[0]?.Subject).toBe(
      renderCopy('en', 'scenario_a.title', { university_name: name.name_en }, { escape: 'none' }),
    );
  }, 60_000);

  describe('per-reason handling of a STALE answer from the money port (TECH_CONSULT-11 Q3)', () => {
    /** The port is spied: `before` runs between WF-02's verdict and the real transition (a racing writer). */
    const withHook = (before: (applicationId: string, call: number) => Promise<void>) => {
      const port = h.runtime.commerce.ineligibility;
      const real = port.enterScenarioA.bind(port);
      let calls = 0;
      const spy = vi.spyOn(port, 'enterScenarioA').mockImplementation(async (input) => {
        calls += 1;
        await before(input.applicationId, calls);
        return real(input);
      });
      return { spy, calls: () => calls };
    };
    const ineligible = async (tag: string) => {
      const cat = await seed(tag, { minGpa100: 95 });
      return cat;
    };

    it('APP_NOT_RESOLVING: terminate, record, write nothing; one port call', async () => {
      const cat = await ineligible('sa-app');
      const hook = withHook(async (id) => {
        await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = ${id}::uuid`.execute(
          db(),
        );
      });
      const { s } = await pay('wf02-sa-app', [cat]);
      await waitFor('the port call', () => Promise.resolve(hook.calls() >= 1 ? true : undefined));
      await new Promise((r) => setTimeout(r, 400));
      const app = await oneApp(s.applicantId);
      expect(app.status).toBe('COLLECTING_DOCS');
      expect(await itemOf(app.order_item_id)).toMatchObject({
        item_status: 'ACTIVE',
        scenario_a_choice_pending: false,
      });
      expect(hook.calls()).toBe(1);
    });

    it('ITEM_NOT_ACTIVE: OPS_REVIEW_REQ + one P1, no retry', async () => {
      const cat = await ineligible('sa-item');
      const events = captureEvents();
      try {
        const hook = withHook(async (id) => {
          await sql`UPDATE commerce.order_item SET item_status = 'REFUNDED' WHERE id = (SELECT order_item_id FROM apps.application WHERE id = ${id}::uuid)`.execute(
            db(),
          );
        });
        const { s } = await pay('wf02-sa-item', [cat]);
        expect((await leaves(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
        await waitFor('the P1', () =>
          Promise.resolve(events.named('INELIGIBLE_ITEM_NOT_ACTIVE').length > 0 ? true : undefined),
        );
        expect(events.named('INELIGIBLE_ITEM_NOT_ACTIVE')).toHaveLength(1);
        expect(hook.calls()).toBe(1);
      } finally {
        events.restore();
      }
    });

    it('PROFILE_DRIFT: one re-read and ONE more port call (2 in all), then OPS_REVIEW_REQ + one P1; no money moved', async () => {
      const cat = await ineligible('sa-drift');
      const events = captureEvents();
      try {
        const hook = withHook(async (id) => {
          // the frozen snapshot moves to another profile version than the order was priced at (applied before BOTH calls)
          await sql`UPDATE apps.application SET matched_profile_snapshot_json = jsonb_set(matched_profile_snapshot_json, '{profile_version}', '999')
                     WHERE id = ${id}::uuid`.execute(db());
        });
        const { s } = await pay('wf02-sa-drift', [cat]);
        const app = await leaves(s.applicantId);
        expect(app.status).toBe('OPS_REVIEW_REQ');
        await waitFor('the P1', () =>
          Promise.resolve(events.named('BLUEPRINT_PROFILE_DRIFT_INELIGIBLE').length > 0 ? true : undefined),
        );
        expect(events.named('BLUEPRINT_PROFILE_DRIFT_INELIGIBLE')).toHaveLength(1);
        expect(hook.calls()).toBe(2);
        expect(await itemOf(app.order_item_id)).toMatchObject({
          item_status: 'ACTIVE',
          scenario_a_choice_pending: false,
        });
      } finally {
        events.restore();
      }
    });

    it('SNAPSHOT_MISSING: OPS_REVIEW_REQ + one BLUEPRINT_SNAPSHOT_MISSING, no recompile loop', async () => {
      const cat = await ineligible('sa-snap');
      const events = captureEvents();
      try {
        const hook = withHook(async (id) => {
          await sql`UPDATE apps.application SET matched_profile_snapshot_json = NULL WHERE id = ${id}::uuid`.execute(
            db(),
          );
        });
        const { s } = await pay('wf02-sa-snap', [cat]);
        expect((await leaves(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
        await waitFor('the P1', () =>
          Promise.resolve(events.named('BLUEPRINT_SNAPSHOT_MISSING').length > 0 ? true : undefined),
        );
        expect(events.named('BLUEPRINT_SNAPSHOT_MISSING')).toHaveLength(1);
        expect(hook.calls()).toBe(1);
      } finally {
        events.restore();
      }
    });

    it('NOT_FOUND: terminate with a P2, one port call', async () => {
      const cat = await ineligible('sa-nf');
      const events = captureEvents();
      try {
        const hook = withHook(async (id) => {
          await sql`DELETE FROM apps.application WHERE id = ${id}::uuid`.execute(db());
        });
        const { s } = await pay('wf02-sa-nf', [cat]);
        await waitFor('the P2', () =>
          Promise.resolve(events.named('BLUEPRINT_APPLICATION_NOT_FOUND').length > 0 ? true : undefined),
        );
        expect(hook.calls()).toBe(1);
        expect((await appOf(s.applicantId)).filter((r) => r.program_id === cat.item.program_id)).toHaveLength(
          0,
        );
      } finally {
        events.restore();
      }
    });

    it('OPS_REVIEW_REQ keeps CFO guard 2 re-arming: an application in ops review is unresolved for the 72 h vest', async () => {
      const cat = await seed('ops-vest', { university: 'QUARANTINED' });
      const { s } = await pay('wf02-ops-vest', [cat]);
      const app = await leaves(s.applicantId);
      expect(app.status).toBe('OPS_REVIEW_REQ');
      const { isUnresolved } = await import('../src/modules/commerce/domain/cfo-guards.js');
      expect(isUnresolved({ applicationStatus: app.status, scenarioAChoicePending: false } as never)).toBe(
        true,
      );
    });
  });

  // ---- ZERO_CASH and the commit-then-crash replay ----------------------------------------------------------------
  describe('ZERO_CASH (M11 / Q5 / MEDIUM-1)', () => {
    /** An INELIGIBLE application whose item is entirely promo-backed (E - Pb <= 0), waiting on a BASELINE node. */
    const zeroCashApp = async (tag: string) => {
      const cat = await seed(tag, { spec: 'BASELINE', minGpa100: 95 });
      const { s } = await pay(`wf02-${tag}`, [cat]);
      const app = await oneApp(s.applicantId);
      await sql`UPDATE commerce.order_item SET promo_credit_backed_eur_cents = entitled_value_eur_cents WHERE id = ${app.order_item_id}::uuid`.execute(
        db(),
      );
      return { cat, s, app };
    };

    it('sends exactly ONE generic notice, arms no reminder timer, raises one P2; the choice is not pending', async () => {
      const { cat, s, app } = await zeroCashApp('zc');
      const events = captureEvents();
      const email = await emailOf(s.applicantId);
      const subject = await scenarioSubject(cat);
      const before = await mailCount(email, subject);
      try {
        await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
        const done = await leaves(s.applicantId);
        expect(done.status).toBe('CANCELLED_INELIGIBLE');
        const item = await itemOf(app.order_item_id);
        expect(item).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: false });
        await waitFor(
          'the generic notice',
          () => workflowStatus(`notice:scenario-a:${item.id}`) === 'SUCCESS',
        );
        expect((await timers(item.id)).filter((t) => t.kind === 'SCENARIO_A_REMINDER_48H')).toEqual([]);
        expect(events.named('SCENARIO_A_ZERO_CASH')).toHaveLength(1);
        expect(await mailCount(email, subject)).toBe(before + 1);
      } finally {
        events.restore();
      }
    }, 60_000);

    it('commit-then-crash replay: the entry commits, the answer is lost, the step retries -> ALREADY_ENTERED{zeroCash} and still exactly one notice', async () => {
      const { cat, s, app } = await zeroCashApp('zcr');
      const port = h.runtime.commerce.ineligibility;
      const real = port.enterScenarioA.bind(port);
      const answers: EnterScenarioAResult[] = [];
      let crashed = false;
      vi.spyOn(port, 'enterScenarioA').mockImplementation(async (input) => {
        const r = await real(input);
        answers.push(r);
        if (!crashed) {
          crashed = true;
          throw new Error('crash after commit');
        }
        return r;
      });
      const email = await emailOf(s.applicantId);
      const subject = await scenarioSubject(cat);
      const before = await mailCount(email, subject);
      await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
      await waitFor(
        'the generic notice',
        () => workflowStatus(`notice:scenario-a:${app.order_item_id}`) === 'SUCCESS',
        30_000,
      );
      expect(answers.map((a) => a.kind)).toEqual(['ZERO_CASH', 'ALREADY_ENTERED']);
      expect(answers[1]).toMatchObject({ itemId: app.order_item_id, zeroCash: true });
      expect(await mailCount(email, subject)).toBe(before + 1);
    }, 60_000);
  });

  it('[LOW-3] an account with deletion requested still enters CREDITED_INELIGIBLE (choice pending, 48 h timer); the system erasure then removes the application and the orphaned reminder mails nobody', async () => {
    const cat = await seed('del', { spec: 'BASELINE', minGpa100: 95 });
    const { s } = await pay('wf02-del', [cat]);
    const app = await oneApp(s.applicantId);
    const email = await emailOf(s.applicantId);
    await sql`UPDATE identity.applicant SET deletion_requested_at = now(), first_deletion_requested_at = now() WHERE id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    await setNodeDepth('wiki.program_season_spec', { id: cat.specId }, 'DEEP_VERIFIED');
    const done = await leaves(s.applicantId);
    expect(done.status).toBe('CANCELLED_INELIGIBLE');
    const item = await itemOf(app.order_item_id);
    expect(item).toMatchObject({ item_status: 'CREDITED_INELIGIBLE', scenario_a_choice_pending: true });
    const reminder = (await timers(item.id)).find((t) => t.kind === 'SCENARIO_A_REMINDER_48H');
    expect(reminder).toBeDefined();
    await waitFor(
      'the immediate choice notice',
      () => workflowStatus(`notice:scenario-a:${item.id}`) === 'SUCCESS',
    );
    // a pending choice is not a D3a block: the paused request is executed by the system (U-T4-1) ...
    expect(await h.runtime.commerce.eraser.isBlocked(s.applicantId)).toBe(false);
    await h.runtime.profile.autoErasePending();
    expect(await appOf(s.applicantId)).toEqual([]);
    expect(
      await db()
        .selectFrom('identity.applicant')
        .select('id')
        .where('id', '=', s.applicantId)
        .executeTakeFirst(),
    ).toBeUndefined();
    // ... and the orphaned 48 h reminder finds no recipient: WF-07 completes without a mail
    const before = await mailCount(email);
    await h.runtime.commerce.dueTimers.runDueTimersNow(new Date(Date.now() + 49 * 3_600_000));
    await waitFor(
      'WF-07 of the orphan',
      () => workflowStatus(`wf07:${item.id}:${reminder?.id ?? ''}`) === 'SUCCESS',
    );
    expect(await mailCount(email)).toBe(before);
  }, 60_000);

  // ---- WF-21 restart sweep ---------------------------------------------------------------------------------------
  it('[M-3] the WF-21 sweep starts WF-02 for an application that is still PAID_RESOLVING_REQ after 2 minutes with no workflow row; younger ones, started ones and a raised attempt behave', async () => {
    const cat = await seed('sweep');
    const s: Session = await c.buyer('wf02-sweep');
    await seedBuyerProfile(h, s.applicantId);
    // a recording starter withholds the post-commit start, as if the process died between the commit and the start
    focus.set(s.applicantId, cat.item.program_id);
    const placed = await c.placeOrder(s, [cat.item, (await seed('swf')).item]);
    const handlerStart = vi.spyOn(h.runtime.commerce.blueprint, 'start').mockResolvedValue();
    try {
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
    } finally {
      handlerStart.mockRestore();
    }
    const app = await oneApp(s.applicantId);
    expect(app.status).toBe('PAID_RESOLVING_REQ');
    expect(workflowStatus(`blueprint:${app.id}:1`)).toBe('');

    // the sweep also reaches stale applications other files left behind: every claim below is about THIS application
    const restartedIds = async (): Promise<string[]> => {
      const events = captureEvents();
      try {
        await h.runtime.commerce.apps.restartSweep();
        return events.named('BLUEPRINT_RESTARTED_BY_SWEEP').map((e) => String(e['applicationId']));
      } finally {
        events.restore();
      }
    };
    // younger than 2 minutes: untouched
    expect(await restartedIds()).not.toContain(app.id);
    expect(workflowStatus(`blueprint:${app.id}:1`)).toBe('');
    await sql`UPDATE apps.application SET created_at = now() - interval '3 minutes' WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    expect(await restartedIds()).toContain(app.id);
    expect((await leaves(s.applicantId)).status).toBe('COLLECTING_DOCS');
    // the DBOS status row lags the application row (reviewer C2-M-3a): wait for it, as the attempt-2 case below does
    await waitFor(
      `the swept workflow to be SUCCESS (${workflowDebug(`blueprint:${app.id}:1`)})`,
      () => workflowStatus(`blueprint:${app.id}:1`) === 'SUCCESS',
      15_000,
    );
    // a second sweep re-starts nothing for it (the workflow row exists), and an Ops-raised attempt is a NEW workflow id
    await sql`UPDATE apps.application SET status = 'PAID_RESOLVING_REQ' WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    expect(await restartedIds()).not.toContain(app.id);
    await sql`UPDATE apps.application SET blueprint_attempt = 2 WHERE id = ${app.id}::uuid`.execute(db());
    expect(await restartedIds()).toContain(app.id);
    await waitFor(
      `attempt 2 (${workflowDebug(`blueprint:${app.id}:2`)})`,
      () => workflowStatus(`blueprint:${app.id}:2`) === 'SUCCESS',
      15_000,
    );
  }, 60_000);

  it('[M-3] an application created without a frozen snapshot is never compiled: sweep -> WF-02 -> OPS_REVIEW_REQ + one P1', async () => {
    const cat = await seed('nosnap');
    const s: Session = await c.buyer('wf02-nosnap');
    await seedBuyerProfile(h, s.applicantId);
    focus.set(s.applicantId, cat.item.program_id);
    const placed = await c.placeOrder(s, [cat.item, (await seed('swf')).item]);
    const handlerStart = vi.spyOn(h.runtime.commerce.blueprint, 'start').mockResolvedValue();
    try {
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
    } finally {
      handlerStart.mockRestore();
    }
    const app = await oneApp(s.applicantId);
    await sql`UPDATE apps.application SET matched_profile_snapshot_json = NULL, created_at = now() - interval '3 minutes' WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    const events = captureEvents();
    try {
      await h.runtime.commerce.apps.restartSweep();
      expect((await leaves(s.applicantId)).status).toBe('OPS_REVIEW_REQ');
      expect(events.named('BLUEPRINT_SNAPSHOT_MISSING')).toHaveLength(1);
    } finally {
      events.restore();
    }
  }, 60_000);

  // ---- WF-21 prune ------------------------------------------------------------------------------------------------
  it('WF-21 prunes inbox rows older than 7 days and keeps the rest', async () => {
    await sql`INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version, requested_at)
              VALUES ('CITY', 'TR-OLD', ${SEASON}, 1, now() - interval '8 days'),
                     ('CITY', 'TR-NEW', ${SEASON}, 1, now() - interval '6 days')`.execute(db());
    const out = await h.runtime.commerce.apps.pruneVerifyRequests();
    expect(out.pruned).toBeGreaterThanOrEqual(1);
    const left = await db()
      .selectFrom('apps.wiki_verify_request')
      .select('node_key')
      .where('node_key', 'in', ['TR-OLD', 'TR-NEW'])
      .execute();
    expect(left.map((r) => r.node_key)).toEqual(['TR-NEW']);
  });

  // ---- P4: deadline timers across a DBOS applicationVersion bump (LAST: it relaunches the durable runtime) -------------
  it('[P4] the three deadline timers fire by time travel after the DBOS applicationVersion changed (timers are data, not workflow state)', async () => {
    const cat = await seed('p4');
    const { s } = await pay('wf02-p4', [cat]);
    const app = await leaves(s.applicantId);
    const close = new Date(app.official_deadline_at ?? 0);
    expect((await timers(app.id)).map((t) => t.kind).sort()).toEqual([
      'APP_DEADLINE',
      'DEADLINE_14D',
      'DEADLINE_72H',
    ]);

    // the application version bumps (a deploy): the engine restarts under a new version, no workflow of the old one is recovered
    const config = loadCoreConfig({ ...process.env, CLIENT_IP_HEADER: 'cf-connecting-ip' });
    const password = (await h.runtime.adapters.secrets.getSecret('dbos_sys_db_password')).trim();
    const pg = config.postgres;
    await shutdownCoreDurable({ keepRegistrations: true });
    await launchCoreDurable(
      `postgres://dbos_sys:${encodeURIComponent(password)}@${pg.host}:${pg.directPort}/${pg.database}?sslmode=${pg.sslmode}`,
      'core-wf-epoch-p4-bump',
    );

    const events = captureEvents();
    try {
      const fired = async (asOf: Date) => {
        await h.runtime.commerce.dueTimers.runDueTimersNow(asOf);
        return (await timers(app.id))
          .filter((t) => t.fired_at !== null)
          .map((t) => t.kind)
          .sort();
      };
      expect(await fired(new Date(close.getTime() - 15 * 86_400_000))).toEqual([]);
      expect(await fired(new Date(close.getTime() - 13 * 86_400_000))).toEqual(['DEADLINE_14D']);
      expect(await fired(new Date(close.getTime() - 2 * 86_400_000))).toEqual([
        'DEADLINE_14D',
        'DEADLINE_72H',
      ]);
      expect(await fired(new Date(close.getTime() + 60_000))).toEqual([
        'APP_DEADLINE',
        'DEADLINE_14D',
        'DEADLINE_72H',
      ]);
      // [T6 M-A3b] a deadline fire is a REMINDER now (COPY-U1 `msg.deadline_*`): one outbox row per kind, keyed by the application
      expect(events.named('DUE_TIMER_DISPATCH_FAILED')).toEqual([]);
      const reminders = async () =>
        (
          await h.runtime.db
            .selectFrom('msg.outbox')
            .select('template_key')
            .where('application_id', '=', app.id)
            .where('template_key', 'in', ['msg.deadline_14d', 'msg.deadline_72h', 'msg.app_deadline'])
            .execute()
        )
          .map((r) => r.template_key)
          .sort();
      for (let i = 0; i < 100 && (await reminders()).length < 3; i += 1)
        await new Promise((r) => setTimeout(r, 100)); // the WF-07 workflow enqueues asynchronously
      expect(await reminders()).toEqual(['msg.app_deadline', 'msg.deadline_14d', 'msg.deadline_72h']);
    } finally {
      events.restore();
    }
    // a new application version is not a state change of the application
    expect((await oneApp(s.applicantId)).status).toBe('COLLECTING_DOCS');
  }, 60_000);
});
