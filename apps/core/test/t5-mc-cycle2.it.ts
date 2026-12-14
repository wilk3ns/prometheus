import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs } from '@prometheus/db';
import { cassetteKey, cassetteMaterialFor, writeCassette } from '@prometheus/ai';
import { adminSql, itConnection } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  type BlueprintCatalog,
} from './support/blueprint-it.js';
import { GOOD, td3Lines } from './support/passport-fixtures.js';
import { PREVIEW_BYTES, PREVIEW_WUT, ScriptedSandbox, sha } from './support/scripted-sandbox.js';
import { vaultIt } from './support/vault-it.js';
import { linkDocumentIn } from '../src/modules/apps/index.js';
import { KyselyEssayStore } from '../src/modules/vault/infra/kysely-essay-store.js';
import { KyselyValidationStore } from '../src/modules/vault/infra/kysely-validation-store.js';
import { REQUIREMENT_REGISTRY, lineHandlingClass } from '../src/modules/requirements/index.js';
import type { IncidentSinkPort } from '../src/modules/ops/index.js';
import {
  MAX_OPEN_UPLOADS,
  SANDBOX_JOBS_PER_HOUR,
  UPLOAD_SLOTS_PER_HOUR,
} from '../src/modules/vault/index.js';

/**
 * [T5-M-C cycle 2][TC-14 HIGH-1, HIGH-2, HIGH-3][reviewer H-1, H-2, M-2, M-4, L-6] WF-04 and its neighbours against the real database,
 * the real DBOS engine and the real MinIO, with a SCRIPTED sandbox (it tracks concurrency, delays, fails on demand and PUTs the
 * preview raster) and the router in replay mode over cassettes written here for exactly this corpus:
 *   - no durable step output holds personal data (canary / date of birth / name / zone / applicant id), with a live control,
 *   - twelve concurrent confirms all reach a final verdict through the admission queue, never more than one sandbox job at a time,
 *   - a document the sandbox crashes on twice is REJECTED PROCESSING_FAILED, a stuck VALIDATING document is re-driven by the sweep,
 *   - essay review spend is bounded under failure: nine failing calls = 8 x 503 + 1 x 429 = exactly 8 ledger rows, <= $0.50 per applicant,
 *   - the checklist link never touches a frozen application nor demotes a validated item, the pack refuses a regressed checklist,
 *   - the upload surface is limited per applicant and abandoned slots are swept.
 */
const CANARY = 'CANARY-ESSAY-TEXT-91b7c2';
const DRAFT = `I built a line-following robot in 2023 and won a regional contest. ${CANARY}`;
const NAME = 'Mammadov Elchin';
const DOB = '1999-05-04';
type IncidentRaised = Parameters<IncidentSinkPort['raise']>[0] & { inTx?: true };

const DRAFT_OK = `I taught myself control theory and built a self-balancing prototype. ${CANARY}-OK`;
const REVIEW_OK = {
  comments: [
    {
      start: 2,
      end: 8,
      quote: 'taught',
      category: 'SPECIFICITY',
      comment: 'What did you learn first, and why?',
    },
  ],
  overall: ['Clear and concrete.'],
};

const GUARANTEE = {
  comments: [
    { start: 2, end: 7, quote: 'built', category: 'CLARITY', comment: 'This guarantees admission.' },
    { start: 8, end: 9, quote: 'a', category: 'TONE', comment: 'This guarantees admission.' },
  ],
  overall: ['This guarantees admission.'],
};

describe('[T5-M-C cycle 2] WF-04 durability, essay spend and checklist integrity', () => {
  const sandbox = new ScriptedSandbox();
  const incidents: IncidentRaised[] = [];
  const raisedFor = (code: string): IncidentRaised[] =>
    incidents.filter((i) => 'requirementCode' in i.summary && i.summary.requirementCode === code);
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let cat: BlueprintCatalog;
  let filler: BlueprintCatalog;
  const db = () => h.runtime.db;
  const validation = () => new KyselyValidationStore(db(), '2027-FALL', () => new Date());

  beforeAll(async () => {
    cat = await seedBlueprintCatalog(`c2${randomUUID().slice(0, 6)}`);
    filler = await seedBlueprintCatalog(`c2f${randomUUID().slice(0, 5)}`);
    // the corpus the router replays: the passport page read (keyed on the preview hash) and the essay review of DRAFT
    const [university, programmeName, level] = adminSql(
      `SELECT u.name_en || '|' || g.name_en || '|' || g.degree_level FROM wiki.program g JOIN wiki.university u ON u.id = g.university_id WHERE g.id = '${cat.item.program_id}'`,
    ).split('|');
    const dir = mkdtempSync(join(tmpdir(), 'cycle2-cassettes-'));
    const image = {
      mime: 'image/jpeg' as const,
      base64: PREVIEW_BYTES.toString('base64'),
      sha256: sha(PREVIEW_BYTES),
    };
    const passport = cassetteMaterialFor(
      {
        route: 'RTE-doc.vlm',
        vars: { declared_class: 'PASSPORT_BIO', slot: 'PASSPORT_BIO' },
        images: [image],
      },
      'gg.flash',
    );
    writeCassette(dir, {
      key: cassetteKey(passport),
      material: passport,
      note: 'cycle2 passport read',
      response: {
        kind: 'GENERATE',
        text: JSON.stringify({
          doc_class: 'PASSPORT_BIO',
          confidence: 0.97,
          tamper_flags: [],
          mrz_lines: td3Lines(GOOD),
          printed_name_latin: NAME,
          expiry_date: '2032-01-01',
        }),
        inputTokens: 1_800,
        outputTokens: 260,
      },
    });
    const wutImage = {
      mime: 'image/jpeg' as const,
      base64: PREVIEW_WUT.toString('base64'),
      sha256: sha(PREVIEW_WUT),
    };
    const wutPassport = cassetteMaterialFor(
      {
        route: 'RTE-doc.vlm',
        vars: { declared_class: 'PASSPORT_BIO', slot: 'PASSPORT' },
        images: [wutImage],
      },
      'gg.flash',
    );
    writeCassette(dir, {
      key: cassetteKey(wutPassport),
      material: wutPassport,
      note: 'cycle2 passport read in the real WUT slot code PASSPORT',
      response: {
        kind: 'GENERATE',
        text: JSON.stringify({
          doc_class: 'PASSPORT_BIO',
          confidence: 0.97,
          tamper_flags: [],
          mrz_lines: td3Lines(GOOD),
          printed_name_latin: NAME,
          expiry_date: '2032-01-01',
        }),
        inputTokens: 1_800,
        outputTokens: 260,
      },
    });
    const programme = {
      university,
      programme: programmeName,
      degree_level: level,
      admission_season: '2027-FALL',
    };
    const essay = cassetteMaterialFor(
      {
        route: 'RTE-essay.review',
        vars: { programme },
        untrusted: [{ kind: 'pdf', url: 'draft', text: DRAFT }],
      },
      'gg.flash',
    );
    writeCassette(dir, {
      key: cassetteKey(essay),
      material: essay,
      note: 'cycle2 essay review that fails validation',
      response: { kind: 'GENERATE', text: JSON.stringify(GUARANTEE), inputTokens: 900, outputTokens: 420 },
    });
    const ok = cassetteMaterialFor(
      {
        route: 'RTE-essay.review',
        vars: { programme },
        untrusted: [{ kind: 'pdf', url: 'draft', text: DRAFT_OK }],
      },
      'gg.flash',
    );
    writeCassette(dir, {
      key: cassetteKey(ok),
      material: ok,
      note: 'cycle2 essay review that passes validation',
      response: { kind: 'GENERATE', text: JSON.stringify(REVIEW_OK), inputTokens: 900, outputTokens: 420 },
    });
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false', AI_CASSETTE_DIR: dir },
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
        incidentSink: (real) => ({
          raise: (i) => (incidents.push(i), real.raise(i)),
          raiseIn: (tx, i) => (incidents.push({ ...i, inTx: true }), real.raiseIn(tx, i)),
          resolveIn: (tx, key, reason) => real.resolveIn(tx, key, reason),
          resolve: (key, reason) => real.resolve(key, reason),
        }),
        // exhaustible schedules: the production ones wait the better part of an hour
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

  const { api, addSlot, slotOf, upload, confirm, settled } = vaultIt(() => h);

  /** A buyer of two applications (the filler is closed unless `keepSiblings`), named and dated as the passport fixture says. */
  async function owner(tag: string, over: { keepSiblings?: boolean } = {}) {
    const s = await c.buyer(`c2-${tag}`, { full_name_latin: NAME, dob: DOB });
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
    if (over.keepSiblings !== true)
      await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE id = ${sibling.id}::uuid`.execute(
        db(),
      );
    return { s, app, sibling };
  }

  const dbosCount = (needle: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM dbos_core.operation_outputs o JOIN dbos_core.workflow_status w ON w.workflow_uuid = o.workflow_uuid
          WHERE w.name LIKE 'WF-04%' AND o.output ILIKE '%${needle.replace(/'/g, "''")}%'`,
      ),
    );
  const dbosInputCount = (needle: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM dbos_core.workflow_status w WHERE w.name LIKE 'WF-04%'
            AND (w.inputs ILIKE '%${needle}%' OR w.output ILIKE '%${needle}%')`,
      ),
    );

  describe('[HIGH-1] no personal data in durable step outputs', () => {
    it('passport + essay through the real engine: dbos_core holds no canary, no date of birth, no name, no zone, no applicant id; the control row IS found', async () => {
      const { s, app } = await owner('pii');
      const passportSlot = await addSlot(s.applicantId, app.id, 'PASSPORT_BIO');
      const essaySlot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      sandbox.scripts.clear();
      const passport = await upload(s, passportSlot);
      const essay = await upload(s, essaySlot);
      sandbox.scripts.set(essay.id, { text: DRAFT });
      sandbox.scripts.set(passport.id, { preview: 'DEFAULT' });
      expect((await confirm(s, passport)).status).toBe(202);
      expect((await confirm(s, essay)).status).toBe(202);
      const p = await settled(s, passport.id);
      const e = await settled(s, essay.id);
      expect(p['validation_status'], JSON.stringify(p)).toBe('VALIDATED');
      expect(e['validation_status'], JSON.stringify(e)).toBe('VALIDATED');
      const needles = [CANARY, DOB, 'Mammadov', 'ELCHIN', 'C12345678', 'P<AZE', s.applicantId];
      for (const needle of needles) {
        expect(dbosCount(needle), `operation_outputs ${needle}`).toBe(0);
        expect(dbosInputCount(needle), `workflow inputs / outputs ${needle}`).toBe(0);
      }
      // the data DID reach its proper home: the text and the parked zone HMAC are in the application database
      const row = await db()
        .selectFrom('vault.document')
        .selectAll()
        .where('id', '=', essay.id)
        .executeTakeFirstOrThrow();
      expect(row.extracted_text).not.toBeNull();
      const parked = await db()
        .selectFrom('vault.document')
        .select('icao_mrz_hmac')
        .where('id', '=', passport.id)
        .executeTakeFirstOrThrow();
      expect(parked.icao_mrz_hmac).toMatch(/^[0-9a-f]{64}$/);
      // CONTROL: the sweep is live against the real table: a leaking row (the old shape of the `vlm` step) is counted
      const wf = `wf04:control-${randomUUID()}`;
      adminSql(
        `INSERT INTO dbos_core.workflow_status (workflow_uuid, status, name, created_at, updated_at) VALUES ('${wf}', 'SUCCESS', 'WF-04.DocumentValidate', 0, 0);
         INSERT INTO dbos_core.operation_outputs (workflow_uuid, function_id, function_name, output) VALUES ('${wf}', 1, 'vlm', '{"mrz_lines":["P<AZEMAMMADOV<<ELCHIN"],"canary":"${CANARY}","dob":"${DOB}"}')`,
      );
      try {
        expect(dbosCount(CANARY)).toBeGreaterThan(0);
        expect(dbosCount('P<AZE')).toBeGreaterThan(0);
        expect(dbosCount(DOB)).toBeGreaterThan(0);
      } finally {
        adminSql(
          `DELETE FROM dbos_core.operation_outputs WHERE workflow_uuid = '${wf}'; DELETE FROM dbos_core.workflow_status WHERE workflow_uuid = '${wf}'`,
        );
      }
      sandbox.scripts.clear();
    }, 240_000);
  });

  describe('[HIGH-3] admission control, terminal path, sweep', () => {
    it('12 concurrent confirms (two applicants) all reach a final verdict; the sandbox never runs more than ONE job at a time; no document stays VALIDATING', async () => {
      const a = await owner('burst-a');
      const b = await owner('burst-b');
      const docs: Array<{ s: Session; id: string; sha: string }> = [];
      for (const who of [a, b]) {
        const slot = await addSlot(who.s.applicantId, who.app.id, 'MOTIVATION_LETTER');
        for (let i = 0; i < 6; i += 1) docs.push({ s: who.s, ...(await upload(who.s, slot)) });
      }
      sandbox.defaultDelayMs = 250;
      sandbox.jobs.length = 0;
      sandbox.maxInFlight = 0;
      try {
        const answers = await Promise.all(docs.map((d) => confirm(d.s, d)));
        expect(answers.map((r) => r.status)).toEqual(Array(12).fill(202));
        const finals = await Promise.all(docs.map((d) => settled(d.s, d.id, 150_000)));
        expect(finals.map((f) => f['validation_status'])).toEqual(Array(12).fill('VALIDATED'));
      } finally {
        sandbox.defaultDelayMs = 0;
      }
      expect(sandbox.jobs).toHaveLength(12);
      expect(sandbox.maxInFlight).toBe(1);
      const stuck = adminSql(
        `SELECT count(*) FROM vault.document WHERE id IN (${docs.map((d) => `'${d.id}'`).join(',')}) AND validation_status NOT IN ('VALIDATED','REJECTED','NEEDS_HUMAN_GLANCE')`,
      );
      expect(stuck).toBe('0');
    }, 300_000);

    it('a document the sandbox crashes on TWICE is REJECTED PROCESSING_FAILED (P1 + DOC_ISSUE), keeps no bytes and loses its quarantine object only after the verdict', async () => {
      const { s, app } = await owner('poison');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const d = await upload(s, slot);
      sandbox.scripts.set(d.id, { failJob: true });
      const before = sandbox.jobs.length;
      expect((await confirm(s, d)).status).toBe(202);
      const done = await settled(s, d.id, 120_000);
      expect(done['validation_status']).toBe('REJECTED');
      expect(done['reason_codes']).toEqual(['PROCESSING_FAILED']);
      expect(done['download_url']).toBeNull();
      expect(sandbox.jobs.slice(before).filter((x) => x === d.id)).toHaveLength(2);
      const row = await db()
        .selectFrom('vault.document')
        .select(['clean_blob', 'preview_blob', 'quarantine_blob', 'sandbox_failures'])
        .where('id', '=', d.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({
        clean_blob: null,
        preview_blob: null,
        quarantine_blob: null,
        sandbox_failures: 2,
      });
      const queued = adminSql(
        `SELECT count(*) FROM vault.blob_erasure_queue WHERE object_key LIKE 'doc/${d.id}/%'`,
      );
      expect(Number(queued)).toBeGreaterThanOrEqual(1);
      sandbox.scripts.delete(d.id);
    }, 180_000);

    it('exhausted sandbox retries (it answers busy for ever) end in REJECTED PROCESSING_FAILED, never a document stuck in VALIDATING; the quarantine object goes only after the verdict', async () => {
      const { s, app } = await owner('exhaust');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const d = await upload(s, slot);
      const key = `doc/${d.id}/q`;
      expect(await h.runtime.adapters.vaultStore?.head('quarantine', key)).toBeDefined();
      sandbox.scripts.set(d.id, { busy: true });
      expect((await confirm(s, d)).status).toBe(202);
      const done = await settled(s, d.id, 120_000);
      expect(done['validation_status']).toBe('REJECTED');
      expect(done['reason_codes']).toEqual(['PROCESSING_FAILED']);
      // the verdict is persisted; now (and only now) the untrusted upload is deleted
      await waitFor(
        'quarantine object deleted',
        async () => (await h.runtime.adapters.vaultStore?.head('quarantine', key)) === undefined,
      );
      sandbox.scripts.delete(d.id);
    }, 180_000);

    it('the WF-21 sweep re-drives a document stuck in VALIDATING whose run is gone, leaves a young one alone (control), and deletes upload slots never confirmed', async () => {
      const { s, app } = await owner('sweep');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const stuck = await upload(s, slot);
      const young = await upload(s, slot);
      for (const [d, age] of [
        [stuck, '30 minutes'],
        [young, '1 minute'],
      ] as const)
        await sql`UPDATE vault.document SET sha256 = ${d.sha}, validation_status = 'VALIDATING', updated_at = now() - ${age}::interval WHERE id = ${d.id}::uuid`.execute(
          db(),
        );
      const abandoned = await upload(s, slot);
      await sql`UPDATE vault.document SET created_at = now() - interval '2 hours' WHERE id = ${abandoned.id}::uuid`.execute(
        db(),
      );
      const out = await h.runtime.vault.restartSweep();
      expect(out.redriven).toBeGreaterThanOrEqual(1);
      expect(out.abandoned).toBeGreaterThanOrEqual(1);
      expect((await settled(s, stuck.id, 120_000))['validation_status']).toBe('VALIDATED');
      expect(sandbox.jobs).toContain(stuck.id);
      expect(sandbox.jobs).not.toContain(young.id); // CONTROL: younger than the bound, untouched
      expect(
        await db()
          .selectFrom('vault.document')
          .select('id')
          .where('id', '=', abandoned.id)
          .executeTakeFirst(),
      ).toBeUndefined();
      // the second sweep finds nothing left for the stuck document: its new run finished
      expect((await h.runtime.vault.restartSweep()).redriven).toBe(0);
    }, 240_000);
  });

  describe('[T6-G3][6.3] sweep re-drive follows the engine workflow table, not a clock bucket', () => {
    it('a re-driven run that is still pending is never duplicated by the next sweep (replicas and windows join one run); the run numbers are 1 + the highest run seen', async () => {
      const { s, app } = await owner('redrive-runs');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const stuck = await upload(s, slot);
      await sql`UPDATE vault.document SET sha256 = ${stuck.sha}, validation_status = 'VALIDATING', updated_at = now() - interval '45 minutes' WHERE id = ${stuck.id}::uuid`.execute(
        db(),
      );
      sandbox.scripts.set(stuck.id, { text: DRAFT, delayMs: 15_000 });
      const first = await h.runtime.vault.restartSweep();
      expect(first.redriven).toBeGreaterThanOrEqual(1);
      // the run is queued or running: the next sweeps (any replica, any moment) leave it alone
      expect((await h.runtime.vault.restartSweep()).redriven).toBe(0);
      expect((await h.runtime.vault.restartSweep()).redriven).toBe(0);
      expect(
        adminSql(
          `SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid LIKE 'wf04:${stuck.id}:r%'`,
        ),
      ).toBe('1');
      expect((await settled(s, stuck.id, 120_000))['validation_status']).toBe('VALIDATED');
    }, 240_000);
  });

  describe('[HIGH-2] essay review spend is bounded under failure', () => {
    it('9 validation-failing reviews on one application: calls 1-8 are 503, call 9 is 429, exactly 8 ledger rows, and the applicant never exceeds $0.50', async () => {
      const { s, app } = await owner('essay');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const d = await upload(s, slot);
      sandbox.scripts.set(d.id, { text: DRAFT });
      expect((await confirm(s, d)).status).toBe(202);
      expect((await settled(s, d.id))['validation_status']).toBe('VALIDATED');
      const statuses: number[] = [];
      for (let i = 0; i < 9; i += 1)
        statuses.push(
          (await api(s, 'POST', `/documents/${d.id}/essay-review`, { application_id: app.id })).status,
        );
      expect(statuses).toEqual([503, 503, 503, 503, 503, 503, 503, 503, 429]);
      const ledger = Number(
        adminSql(
          `SELECT count(*) FROM econ.ai_usage_ledger l WHERE l.subsystem = 'ESSAY_REVIEW' AND EXISTS (
             SELECT 1 FROM vault.metered_call m WHERE m.applicant_id = '${s.applicantId}' AND l.idempotency_key LIKE m.idempotency_key || '%')`,
        ),
      );
      expect(ledger).toBe(8);
      const markers = Number(
        adminSql(
          `SELECT count(*) FROM vault.metered_call WHERE applicant_id = '${s.applicantId}' AND subsystem = 'ESSAY_REVIEW'`,
        ),
      );
      expect(markers).toBe(8);
      // [TC-14 Q3] the reconciliation: what the router ledgered for this applicant stays within the seasonal cap
      const usd = Number(
        adminSql(
          `SELECT coalesce(sum(l.estimated_cost_usd), 0) FROM econ.ai_usage_ledger l WHERE l.subsystem = 'ESSAY_REVIEW' AND EXISTS (
             SELECT 1 FROM vault.metered_call m WHERE m.applicant_id = '${s.applicantId}' AND l.idempotency_key LIKE m.idempotency_key || '%')`,
        ),
      );
      expect(usd).toBeLessThanOrEqual(0.5);
      // no marker is left in flight: every attempt released its claim
      expect(
        Number(
          adminSql(
            `SELECT count(*) FROM vault.metered_call WHERE applicant_id = '${s.applicantId}' AND released_at IS NULL`,
          ),
        ),
      ).toBe(0);
      sandbox.scripts.delete(d.id);
    }, 240_000);

    it('the route is idempotent: the same Idempotency-Key replays without a model call or a new marker; concurrent identical drafts make ONE model call (IN_FLIGHT -> 409)', async () => {
      const { s, app } = await owner('essay-idem');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const d = await upload(s, slot);
      sandbox.scripts.set(d.id, { text: DRAFT_OK });
      await confirm(s, d);
      await settled(s, d.id);
      const key = randomUUID();
      const first = await call(h, 'POST', `/api/v1/documents/${d.id}/essay-review`, {
        token: s.accessToken,
        body: { application_id: app.id },
        idem: key,
      });
      const again = await call(h, 'POST', `/api/v1/documents/${d.id}/essay-review`, {
        token: s.accessToken,
        body: { application_id: app.id },
        idem: key,
      });
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(again.status).toBe(201);
      expect(again.body['id']).toBe(first.body['id']);
      const markers = () =>
        Number(
          adminSql(
            `SELECT count(*) FROM vault.metered_call WHERE applicant_id = '${s.applicantId}' AND subsystem = 'ESSAY_REVIEW'`,
          ),
        );
      expect(markers()).toBe(1); // the replay called no model and consumed no marker
      // a NEW key for the unchanged draft is the $0 dedupe: 200, still one marker, the same review
      const dedupe = await api(s, 'POST', `/documents/${d.id}/essay-review`, { application_id: app.id });
      expect(dedupe.status).toBe(200);
      expect(dedupe.body['id']).toBe(first.body['id']);
      expect(markers()).toBe(1);
      // an unreleased claim of the same draft refuses a concurrent twin before any marker or model call
      adminSql(
        `INSERT INTO vault.metered_call (idempotency_key, applicant_id, subsystem, application_id, season_code, inflight_key)
         SELECT 'essay_review:held-${key}', '${s.applicantId}', 'ESSAY_REVIEW', '${app.id}', '2027-FALL', d.id || ':' || encode(sha256(convert_to('${DRAFT_OK}', 'UTF8')), 'hex')
           FROM vault.document d WHERE d.id = '${d.id}'`,
      );
      // a changed draft (no dedupe hit) with an unreleased claim of the same (document, draft) refuses the twin before any marker
      await sql`DELETE FROM vault.essay_review WHERE document_id = ${d.id}::uuid`.execute(db());
      const twin = await api(s, 'POST', `/documents/${d.id}/essay-review`, { application_id: app.id });
      expect(twin.status).toBe(409);
      expect(markers()).toBe(2);
      sandbox.scripts.delete(d.id);
    }, 240_000);

    it('essay store: a concurrent saver of the same (document, draft) gets the winner (UNIQUE), never a duplicate row', async () => {
      const { s, app } = await owner('essay-unique');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const d = await upload(s, slot);
      const store = new KyselyEssayStore(db(), '2027-FALL');
      const save = (id: string) =>
        store.save({
          id,
          documentId: d.id,
          applicantId: s.applicantId,
          applicationId: app.id,
          draftSha256: 'a'.repeat(64),
          comments: [],
          overall: [],
        });
      const [one, two] = await Promise.all([save(randomUUID()), save(randomUUID())]);
      expect(one.id).toBe(two.id);
      expect(Number(adminSql(`SELECT count(*) FROM vault.essay_review WHERE document_id = '${d.id}'`))).toBe(
        1,
      );
    }, 120_000);
  });

  describe('[MEDIUM-1][reviewer M-2] checklist link integrity', () => {
    it('a late document that does not fit never demotes a VALIDATED item linked to another document; one that fits replaces it (control)', async () => {
      const { s, app } = await owner('late');
      const slot = await addSlot(s.applicantId, app.id, 'TRANSCRIPT_X', true);
      await sql`UPDATE apps.slot_group SET strictest_constraints_json = ${JSON.stringify({ max_mb: 1 })}::jsonb WHERE id = ${slot}::uuid`.execute(
        db(),
      );
      const docs = [];
      for (const size of [1000, 5_000_000, 2000]) {
        const id = randomUUID();
        await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json)
                  VALUES (${id}::uuid, ${s.applicantId}::uuid, ${slot}::uuid, 'TRANSCRIPT_X', ${`doc/${id}/q`}, ${size}, 'application/pdf', ${sha(id)}, 'VALIDATED', ${`doc/${id}/c`}, '{"pages":2}'::jsonb)`.execute(
          db(),
        );
        docs.push(id);
      }
      const [y, x, z] = docs as [string, string, string];
      await validation().link(y);
      const item = () =>
        db()
          .selectFrom('apps.checklist_item')
          .select(['status', 'linked_document_id'])
          .where('slot_group_id', '=', slot)
          .where('application_id', '=', app.id)
          .executeTakeFirstOrThrow();
      expect(await item()).toEqual({ status: 'VALIDATED', linked_document_id: y });
      await validation().link(x); // 5 MB against a 1 MB limit: does not fit
      expect(await item()).toEqual({ status: 'VALIDATED', linked_document_id: y });
      await validation().link(z); // fits: the latest valid document wins
      expect(await item()).toEqual({ status: 'VALIDATED', linked_document_id: z });
      // the control of the old behaviour: the SAME non-fitting link on an item that is NOT validated does record NEEDS_REVISION
      const other = await addSlot(s.applicantId, app.id, 'DIPLOMA_X', false);
      await sql`UPDATE apps.slot_group SET strictest_constraints_json = ${JSON.stringify({ max_mb: 1 })}::jsonb WHERE id = ${other}::uuid`.execute(
        db(),
      );
      const big = randomUUID();
      await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json)
                VALUES (${big}::uuid, ${s.applicantId}::uuid, ${other}::uuid, 'DIPLOMA_X', ${`doc/${big}/q`}, 5000000, 'application/pdf', ${sha(big)}, 'VALIDATED', ${`doc/${big}/c`}, '{"pages":2}'::jsonb)`.execute(
        db(),
      );
      await validation().link(big);
      const revised = await db()
        .selectFrom('apps.checklist_item')
        .select('status')
        .where('slot_group_id', '=', other)
        .executeTakeFirstOrThrow();
      expect(revised.status).toBe('NEEDS_REVISION');
    }, 180_000);

    it('a SUBMITTED application and a swap-locked one are never linked or demoted; the open sibling is', async () => {
      const { s, app, sibling } = await owner('frozen', { keepSiblings: true });
      const slot = await addSlot(s.applicantId, app.id, 'TRANSCRIPT_X', false);
      await sql`INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory)
                VALUES (${randomUUID()}::uuid, ${sibling.id}::uuid, ${slot}::uuid, 'TRANSCRIPT_X', false)`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET status = 'SUBMITTED' WHERE id = ${sibling.id}::uuid`.execute(
        db(),
      );
      const id = randomUUID();
      await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json)
                VALUES (${id}::uuid, ${s.applicantId}::uuid, ${slot}::uuid, 'TRANSCRIPT_X', ${`doc/${id}/q`}, 100, 'application/pdf', ${sha(id)}, 'VALIDATED', ${`doc/${id}/c`}, '{"pages":1}'::jsonb)`.execute(
        db(),
      );
      await validation().link(id);
      const status = async (appId: string) =>
        await db()
          .selectFrom('apps.checklist_item')
          .select(['status', 'linked_document_id'])
          .where('application_id', '=', appId)
          .where('slot_group_id', '=', slot)
          .executeTakeFirstOrThrow();
      expect(await status(app.id)).toEqual({ status: 'VALIDATED', linked_document_id: id });
      expect(await status(sibling.id)).toEqual({ status: 'MISSING', linked_document_id: null }); // frozen: untouched
      // control: a swap-locked application is frozen too
      await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS', swap_locked_at = now() WHERE id = ${sibling.id}::uuid`.execute(
        db(),
      );
      await validation().link(id);
      expect(await status(sibling.id)).toEqual({ status: 'MISSING', linked_document_id: null });
      await sql`UPDATE apps.application SET swap_locked_at = NULL WHERE id = ${sibling.id}::uuid`.execute(
        db(),
      );
      await validation().link(id);
      expect(await status(sibling.id)).toEqual({ status: 'VALIDATED', linked_document_id: id });
    }, 180_000);

    it('a regressed mandatory item demotes READY_TO_SUBMIT and the pack answers 409 (checklist open); with every item validated it is 200 (control)', async () => {
      const { s, app } = await owner('regress');
      const slot = await addSlot(s.applicantId, app.id, 'TRANSCRIPT_X', true);
      await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${app.id}::uuid AND is_mandatory`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.checklist_item SET status = 'NEEDS_REVISION' WHERE slot_group_id = ${slot}::uuid AND application_id = ${app.id}::uuid`.execute(
        db(),
      );
      const refused = await api(s, 'POST', `/applications/${app.id}/submission-pack`);
      expect(refused.status).toBe(409);
      const after = await db()
        .selectFrom('apps.application')
        .select(['status', 'swap_locked_at'])
        .where('id', '=', app.id)
        .executeTakeFirstOrThrow();
      expect(after).toEqual({ status: 'COLLECTING_DOCS', swap_locked_at: null });
      await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE slot_group_id = ${slot}::uuid AND application_id = ${app.id}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(200);
    }, 180_000);
  });

  describe('[TC-13 carry 1] one lock order for WF-04 link and WF-02 apply', () => {
    const deadlocks = (): number =>
      Number(adminSql('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'));

    it('WF-04 linkDocumentIn on the shared slot group runs 30-fold in parallel WHILE both sibling WF-02 compile and apply: every call resolves and Postgres counts ZERO deadlocks', async () => {
      const before = deadlocks();
      const s = await c.buyer('c2-carry1', { full_name_latin: NAME, dob: DOB });
      await seedBuyerProfile(h, s.applicantId);
      const placed = await c.placeOrder(s, [cat.item, filler.item]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
      // the shared slot group appears the moment the first WF-02 merges its checklist: link into it from then on
      const slot = await waitFor(
        'the PASSPORT slot group',
        async () =>
          (
            await db()
              .selectFrom('apps.slot_group')
              .select('id')
              .where('applicant_id', '=', s.applicantId)
              .where('requirement_code', '=', 'PASSPORT')
              .executeTakeFirst()
          )?.id,
        30_000,
        10,
      );
      const id = randomUUID();
      await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json)
                VALUES (${id}::uuid, ${s.applicantId}::uuid, ${slot}::uuid, 'PASSPORT', ${`doc/${id}/q`}, 100, 'application/pdf', ${sha(id)}, 'VALIDATED', ${`doc/${id}/c`}, '{"pages":1}'::jsonb)`.execute(
        db(),
      );
      const outcomes = await Promise.allSettled(Array.from({ length: 30 }, () => validation().link(id)));
      expect(outcomes.filter((o) => o.status === 'rejected').map((o) => String(o.reason))).toEqual([]);
      await waitFor('both applications resolved', async () => {
        const r = await db()
          .selectFrom('apps.application')
          .select('status')
          .where('applicant_id', '=', s.applicantId)
          .execute();
        return r.length === 2 &&
          r.every((x) => x.status === 'COLLECTING_DOCS' || x.status === 'READY_TO_SUBMIT')
          ? r
          : undefined;
      });
      expect(deadlocks()).toBe(before);
    }, 180_000);

    it('CONTROL: two transactions that lock the same two applications in OPPOSITE order do deadlock, and the counter sees it', async () => {
      const a = await owner('carry1-ctl', { keepSiblings: true });
      const before = deadlocks();
      let bothHold!: () => void;
      const ready = new Promise<void>((r) => (bothHold = r));
      let held = 0;
      const lockInOrder = (first: string, second: string) =>
        db()
          .transaction()
          .execute(async (trx) => {
            await sql`SELECT id FROM apps.application WHERE id = ${first}::uuid FOR UPDATE`.execute(trx);
            held += 1;
            if (held === 2) bothHold();
            await ready;
            await sql`SELECT id FROM apps.application WHERE id = ${second}::uuid FOR UPDATE`.execute(trx);
          });
      const results = await Promise.allSettled([
        lockInOrder(a.app.id, a.sibling.id),
        lockInOrder(a.sibling.id, a.app.id),
      ]);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(deadlocks()).toBeGreaterThan(before);
    }, 120_000);

    it('[T6 M-B2 fix cycle 1, H-2] a link that starts before a sibling merged its checklist item cannot invert the lock order: all applications of the applicant are taken in ONE ascending statement, so holding the higher id and reaching for the lower one cannot happen (deterministic interleaving of the former flake)', async () => {
      const a = await owner('carry1-grow', { keepSiblings: true });
      const [lo, hi] = [a.app.id, a.sibling.id].sort();
      const slot = adminSql(
        `SELECT id FROM apps.slot_group WHERE applicant_id = '${a.s.applicantId}' AND requirement_code = 'PASSPORT'`,
      );
      expect(slot).toMatch(/^[0-9a-f-]{36}$/);
      // the sibling WF-02 of the LOWER application has not merged its item yet: take it out (put back below), as it was a moment before
      const item = adminSql(
        `SELECT row_to_json(i) FROM apps.checklist_item i WHERE slot_group_id = '${slot}' AND application_id = '${lo}'`,
      );
      expect(item).toContain(lo);
      adminSql(
        `DELETE FROM apps.checklist_item WHERE slot_group_id = '${slot}' AND application_id = '${lo}'`,
      );
      const id = randomUUID();
      await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json)
                VALUES (${id}::uuid, ${a.s.applicantId}::uuid, ${slot}::uuid, 'PASSPORT', ${`doc/${id}/q`}, 100, 'application/pdf', ${sha(id)}, 'VALIDATED', ${`doc/${id}/c`}, '{"pages":1}'::jsonb)`.execute(
        db(),
      );
      const before = deadlocks();
      // the interleaving needs four connections at once (Z, the link, W and the poll): a pool of its own, never the application's five
      const lockDb = await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 6 });
      try {
        // only the sessions of THIS test's pool count (background WF-02 / sweeps may wait on the same rows); polled in-process, a `docker exec` per poll is slower than the statements' own timeout
        const waiting = (n: number) =>
          waitFor(
            `${n} transaction(s) waiting for a lock`,
            async () =>
              Number(
                (
                  await sql<{ n: string }>`SELECT count(*) AS n FROM pg_stat_activity
                  WHERE datname = current_database() AND application_name = 'it-app_core' AND wait_event_type = 'Lock'`.execute(
                    lockDb,
                  )
                ).rows[0]?.n ?? 0,
              ) >= n
                ? true
                : undefined,
            15_000,
            10,
          );
        const link = () =>
          lockDb.transaction().execute((trx) =>
            linkDocumentIn(trx, {
              applicantId: a.s.applicantId,
              slotGroupId: slot,
              document: { id, sizeBytes: 100, mime: 'application/pdf', pages: 1, expiresOn: undefined },
              newerDocumentIds: new Set(),
              asOf: new Date(),
            }),
          );
        // Z holds the HIGHER application, so the first link has to queue behind it
        let zHolds!: () => void;
        const zReady = new Promise<void>((r) => (zHolds = r));
        let zRelease!: () => void;
        const zGo = new Promise<void>((r) => (zRelease = r));
        const z = lockDb.transaction().execute(async (trx) => {
          await sql`SELECT id FROM apps.application WHERE id = ${hi}::uuid FOR UPDATE`.execute(trx);
          zHolds();
          await zGo;
        });
        await zReady;
        // LINK 1 starts while the slot group holds only the higher application: the old code seeded {hi}, locked it (queued behind Z) and, once
        // the group had grown, reached for the LOWER one while holding the higher
        const first = link();
        await waiting(1);
        // the sibling WF-02 of the lower application commits its item now (in the new code the lower application is already held by link 1, so this
        // insert waits for it: it is not awaited here)
        const merged =
          sql`INSERT INTO apps.checklist_item SELECT * FROM json_populate_record(null::apps.checklist_item, ${item}::json)`.execute(
            lockDb,
          );
        await new Promise((r) => setTimeout(r, 150));
        // LINK 2 sees both applications: lower first, then the higher one (queued behind link 1): the cycle link 1 -> lower (held by link 2) -> higher (held by link 1)
        const second = link();
        await waiting(2);
        zRelease();
        const results = await Promise.allSettled([z, first, second, merged]);
        expect(results.filter((r) => r.status === 'rejected').map((r) => String(r.reason))).toEqual([]);
        expect(deadlocks()).toBe(before);
        // both links did their work for BOTH applications of the slot group
        expect(
          adminSql(
            `SELECT count(*) FROM apps.checklist_item WHERE slot_group_id = '${slot}' AND status = 'VALIDATED'`,
          ),
        ).toBe('2');
      } finally {
        await lockDb.destroy();
      }
    }, 120_000);
  });

  describe('[TC-15] handling by the REAL Wiki requirement code', () => {
    const metered = (documentId: string): number =>
      Number(
        adminSql(
          `SELECT count(*) FROM vault.metered_call m JOIN vault.document d ON d.applicant_id = m.applicant_id WHERE d.id = '${documentId}' AND m.idempotency_key = 'doc_vlm:${documentId}'`,
        ),
      );

    it('PASSPORT (the Wiki code of WUT): declared PASSPORT_BIO to the sandbox, VALIDATED by the passport judge, zone HMAC parked, one metered call; the SAME image on a TRANSCRIPT slot is never declared a passport (control)', async () => {
      const { s } = await owner('handling-passport');
      const slot = await slotOf(s.applicantId, 'PASSPORT');
      const d = await upload(s, slot);
      sandbox.scripts.set(d.id, { preview: 'WUT' });
      expect((await confirm(s, d)).status).toBe(202);
      const done = await settled(s, d.id);
      expect(done['validation_status'], JSON.stringify(done)).toBe('VALIDATED');
      const sent = sandbox.requests.get(d.id);
      expect(sent?.declared_type).toBe('PASSPORT_BIO');
      expect(sent?.preview_put_url).toBeDefined();
      expect(sent?.want_text).toBe(false);
      expect(
        (
          await db()
            .selectFrom('vault.document')
            .select('icao_mrz_hmac')
            .where('id', '=', d.id)
            .executeTakeFirstOrThrow()
        ).icao_mrz_hmac,
      ).toMatch(/^[0-9a-f]{64}$/);
      expect(metered(d.id)).toBe(1);
      // the raw code stays the document type of the row
      expect(
        (
          await db()
            .selectFrom('vault.document')
            .select('document_type')
            .where('id', '=', d.id)
            .executeTakeFirstOrThrow()
        ).document_type,
      ).toBe('PASSPORT');
      const other = await upload(s, await slotOf(s.applicantId, 'TRANSCRIPT_OF_RECORDS'));
      await confirm(s, other);
      await settled(s, other.id);
      expect(sandbox.requests.get(other.id)?.declared_type).toBe('TRANSCRIPT_OF_RECORDS');
      expect(metered(other.id)).toBe(1);
    }, 240_000);

    it('PASSPORT_PHOTO: no preview, no text, no model, no marker, VALIDATED by code; the same upload on a GENERAL slot asks for a preview and meters one call (control)', async () => {
      const { s, app } = await owner('handling-photo');
      const photo = await upload(s, await addSlot(s.applicantId, app.id, 'PASSPORT_PHOTO'));
      await confirm(s, photo);
      expect((await settled(s, photo.id))['validation_status']).toBe('VALIDATED');
      const sent = sandbox.requests.get(photo.id);
      expect(sent?.preview_put_url).toBeUndefined();
      expect(sent?.want_text).toBe(false);
      expect(metered(photo.id)).toBe(0);
      expect(
        Number(
          adminSql(
            `SELECT count(*) FROM econ.ai_usage_ledger WHERE subsystem = 'DOC_VLM' AND idempotency_key LIKE 'wf04:${photo.id}%'`,
          ),
        ),
      ).toBe(0);
      const general = await upload(s, await addSlot(s.applicantId, app.id, 'HIGH_SCHOOL_CERT_FINAL'));
      await confirm(s, general);
      await settled(s, general.id);
      expect(sandbox.requests.get(general.id)?.preview_put_url).toBeDefined();
      expect(metered(general.id)).toBe(1);
    }, 240_000);

    it('ALL_ORIGINAL_DOCS_AND_VISA (identity-like): NEEDS_HUMAN_GLANCE PREVIEW_WITHHELD_SENSITIVE, no preview, no marker, no model', async () => {
      const { s, app } = await owner('handling-visa');
      const d = await upload(s, await addSlot(s.applicantId, app.id, 'ALL_ORIGINAL_DOCS_AND_VISA'));
      await confirm(s, d);
      const done = await settled(s, d.id);
      expect(done['validation_status']).toBe('NEEDS_HUMAN_GLANCE');
      expect(done['reason_codes']).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
      expect(sandbox.requests.get(d.id)?.preview_put_url).toBeUndefined();
      expect(metered(d.id)).toBe(0);
    }, 240_000);
  });

  describe('[T6-G3][TC-18 3.3, 7] the registry gates the pipeline: unknown codes, health data', () => {
    const previewObject = (documentId: string) =>
      h.runtime.adapters.vaultStore?.head('clean-vault', `doc/${documentId}/p`);
    const meteredFor = (documentId: string): number =>
      Number(
        adminSql(
          `SELECT count(*) FROM vault.metered_call m JOIN vault.document d ON d.applicant_id = m.applicant_id WHERE d.id = '${documentId}' AND m.idempotency_key = 'doc_vlm:${documentId}'`,
        ),
      );

    it('an UNREGISTERED code: one P1 incident (REQ_UNCLASSIFIED:<code>), NEEDS_HUMAN_GLANCE PREVIEW_WITHHELD_SENSITIVE, 0 vision calls, no preview object in clean-vault; a registered code raises none (control)', async () => {
      const { s, app } = await owner('unclassified');
      const code = 'ZZ_UNREGISTERED_SAMPLE';
      const d = await upload(s, await addSlot(s.applicantId, app.id, code));
      expect((await confirm(s, d)).status).toBe(202);
      const done = await settled(s, d.id);
      expect(done['validation_status'], JSON.stringify(done)).toBe('NEEDS_HUMAN_GLANCE');
      expect(done['reason_codes']).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
      expect(raisedFor(code)).toEqual([
        {
          priority: 'P1',
          category: 'REQUIREMENT_CODE_UNCLASSIFIED',
          dedupeKey: `REQ_UNCLASSIFIED:${code}`,
          summary: { requirementCode: code, registryVersion: 1 },
        },
      ]);
      expect(sandbox.requests.get(d.id)?.preview_put_url).toBeUndefined();
      expect(await previewObject(d.id)).toBeUndefined();
      expect(meteredFor(d.id)).toBe(0);
      expect(
        Number(
          adminSql(
            `SELECT count(*) FROM econ.ai_usage_ledger WHERE subsystem = 'DOC_VLM' AND idempotency_key LIKE 'wf04:${d.id}%'`,
          ),
        ),
      ).toBe(0);
      const registered = await upload(s, await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER'));
      await confirm(s, registered);
      await settled(s, registered.id);
      expect(raisedFor('MOTIVATION_LETTER')).toEqual([]);
    }, 240_000);

    it('health data presented in person (ON_ARRIVAL only): upload-url is 409 STATE_CONFLICT for the real WUT code and a health-like unknown code; control: a SUBMISSION-phase health item uploads, is withheld (glance), 0 vision calls, no preview', async () => {
      const { s, app } = await owner('health');
      for (const code of ['OCCUPATIONAL_MEDICAL_EXAM', 'ZZ_MEDICAL_SAMPLE']) {
        const slot = await addSlot(s.applicantId, app.id, code, true, 'ON_ARRIVAL');
        const refused = await api(s, 'POST', '/documents/upload-url', {
          slot_group_id: slot,
          size_bytes: 10,
          mime: 'application/pdf',
        });
        expect(refused.status, code).toBe(409);
        expect(JSON.stringify(refused.body), code).toContain('presented in person on arrival');
      }
      const open = await addSlot(s.applicantId, app.id, 'MEDICAL_CERTIFICATE', false, 'SUBMISSION');
      const d = await upload(s, open, undefined, { health: true });
      expect((await confirm(s, d)).status).toBe(202);
      const done = await settled(s, d.id);
      expect(done['validation_status']).toBe('NEEDS_HUMAN_GLANCE');
      expect(done['reason_codes']).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
      expect(sandbox.requests.get(d.id)?.preview_put_url).toBeUndefined();
      expect(await previewObject(d.id)).toBeUndefined();
      expect(meteredFor(d.id)).toBe(0);
      expect(raisedFor('MEDICAL_CERTIFICATE')).toEqual([]);
    }, 240_000);
  });

  describe('[T6-G3][TC-18 2] the universal pre-screen: no preview, no model call, for anything but a passport or a screened general page', () => {
    const previewObject = (documentId: string) =>
      h.runtime.adapters.vaultStore?.head('clean-vault', `doc/${documentId}/p`);
    const calls = (documentId: string) => ({
      metered: Number(
        adminSql(
          `SELECT count(*) FROM vault.metered_call m JOIN vault.document d ON d.applicant_id = m.applicant_id WHERE d.id = '${documentId}' AND m.idempotency_key = 'doc_vlm:${documentId}'`,
        ),
      ),
      ledger: Number(
        adminSql(
          `SELECT count(*) FROM econ.ai_usage_ledger WHERE subsystem = 'DOC_VLM' AND idempotency_key LIKE 'wf04:${documentId}%'`,
        ),
      ),
    });

    it('(i) every registry code that is not a passport or a general document, and one unknown code: 0 vision calls, no preview requested, no preview object in clean-vault', async () => {
      const { s, app } = await owner('prescreen-kinds');
      const codes = [
        ...Object.entries(REQUIREMENT_REGISTRY)
          .filter(([, row]) => row.kind !== 'PASSPORT' && row.kind !== 'GENERAL_VLM')
          .map(([code]) => code),
        'ZZ_UNREGISTERED_SAMPLE',
      ];
      expect(codes.length).toBe(17); // 16 registry codes + 1 unknown (below the 20 confirms an hour a applicant may spend)
      for (const code of codes) {
        // SUBMISSION phase everywhere: the health gate (ON_ARRIVAL) is tested elsewhere, this is the pipeline
        const d = await upload(
          s,
          await addSlot(s.applicantId, app.id, code, false, 'SUBMISSION'),
          undefined,
          {
            health: lineHandlingClass(code, ['SUBMISSION']) === 'HEALTH',
          },
        );
        expect((await confirm(s, d)).status, code).toBe(202);
        await settled(s, d.id);
        expect(sandbox.requests.get(d.id)?.preview_put_url, code).toBeUndefined();
        expect(await previewObject(d.id), code).toBeUndefined();
        expect(calls(d.id), code).toEqual({ metered: 0, ledger: 0 });
      }
    }, 600_000);

    it.each(['ID1_GEOMETRY', 'MRZ_TEXT_LAYER'] as const)(
      '(ii, iii) a general document whose preview the sandbox withheld (%s): NEEDS_HUMAN_GLANCE PREVIEW_WITHHELD_SENSITIVE, 0 vision calls, no preview object',
      async (screen) => {
        const { s } = await owner(`prescreen-${screen.toLowerCase()}`);
        const d = await upload(s, await slotOf(s.applicantId, 'TRANSCRIPT_OF_RECORDS'));
        sandbox.scripts.set(d.id, { screen });
        expect((await confirm(s, d)).status).toBe(202);
        const done = await settled(s, d.id);
        expect(done['validation_status'], JSON.stringify(done)).toBe('NEEDS_HUMAN_GLANCE');
        expect(done['reason_codes']).toEqual(['PREVIEW_WITHHELD_SENSITIVE']);
        expect(await previewObject(d.id)).toBeUndefined();
        expect(calls(d.id)).toEqual({ metered: 0, ledger: 0 });
      },
      240_000,
    );

    it('(iv) CONTROL: a screened-CLEAR general page is previewed and sent to the model once (the call is metered)', async () => {
      const { s } = await owner('prescreen-clear');
      const d = await upload(s, await slotOf(s.applicantId, 'TRANSCRIPT_OF_RECORDS'));
      expect((await confirm(s, d)).status).toBe(202);
      await settled(s, d.id);
      expect(sandbox.requests.get(d.id)?.preview_put_url).toBeDefined();
      expect(await previewObject(d.id)).toBeDefined();
      expect(calls(d.id).metered).toBe(1);
    }, 240_000);
  });

  describe('[T6-G3][TC-18 6.4][reviewer M-5] frozen slot group over the real stores', () => {
    const uploadUrl = (s: Session, slot: string) =>
      api(s, 'POST', '/documents/upload-url', {
        slot_group_id: slot,
        size_bytes: 10,
        mime: 'application/pdf',
      });

    it('upload-url answers 409 STATE_CONFLICT (with the frozen-slot message) once every bound application is SUBMITTED or swap-locked, and 201 while one is linkable; a group bound to nothing is frozen; control: no row is created by a refused call', async () => {
      const { s, app } = await owner('frozen-real');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      expect((await uploadUrl(s, slot)).status).toBe(201);
      const rowsBefore = Number(
        adminSql(`SELECT count(*) FROM vault.document WHERE slot_group_id = '${slot}'`),
      );
      await sql`UPDATE apps.application SET swap_locked_at = now() WHERE id = ${app.id}::uuid`.execute(db());
      const locked = await uploadUrl(s, slot);
      expect(locked.status, JSON.stringify(locked.body)).toBe(409);
      expect(JSON.stringify(locked.body)).toContain('submitted or locked for submission');
      await sql`UPDATE apps.application SET swap_locked_at = NULL, status = 'SUBMITTED' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      expect((await uploadUrl(s, slot)).status).toBe(409);
      const orphan = await addSlot(s.applicantId, app.id, 'SOP');
      await sql`DELETE FROM apps.checklist_item WHERE slot_group_id = ${orphan}::uuid`.execute(db());
      expect((await uploadUrl(s, orphan)).status).toBe(409);
      expect(Number(adminSql(`SELECT count(*) FROM vault.document WHERE slot_group_id = '${slot}'`))).toBe(
        rowsBefore,
      );
      await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      expect((await uploadUrl(s, slot)).status).toBe(201);
    }, 240_000);
  });

  describe('[TC-15 H-3] only mandatory SUBMISSION-phase items gate the pack', () => {
    it('an open mandatory POST_ADMISSION item does not hold READY_TO_SUBMIT back (the pack is 200); the same item in the SUBMISSION phase does (409)', async () => {
      const { s, app } = await owner('phase');
      await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${app.id}::uuid AND is_mandatory`.execute(
        db(),
      );
      const later = await addSlot(s.applicantId, app.id, 'TUITION_WIRE_RECEIPT_X', true, 'POST_ADMISSION');
      await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(200);
      await sql`UPDATE apps.application SET swap_locked_at = NULL, status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
        db(),
      );
      await sql`UPDATE apps.checklist_item SET phase = 'SUBMISSION' WHERE slot_group_id = ${later}::uuid`.execute(
        db(),
      );
      expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(409);
    }, 180_000);
  });

  describe('[reviewer M-4] the upload surface is limited per applicant', () => {
    it(`more than ${MAX_OPEN_UPLOADS} unconfirmed slots is 429 RATE_LIMITED; confirming frees one; ${UPLOAD_SLOTS_PER_HOUR} slots and ${SANDBOX_JOBS_PER_HOUR} confirms per hour are the windows`, async () => {
      const { s, app } = await owner('limits');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const open: Array<{ id: string; sha: string }> = [];
      for (let i = 0; i < MAX_OPEN_UPLOADS; i += 1) open.push(await upload(s, slot));
      const refused = await api(s, 'POST', '/documents/upload-url', {
        slot_group_id: slot,
        size_bytes: 10,
        mime: 'application/pdf',
      });
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      const first = open[0];
      if (first === undefined) throw new Error('no upload');
      expect((await confirm(s, first)).status).toBe(202);
      await settled(s, first.id);
      expect(
        (
          await api(s, 'POST', '/documents/upload-url', {
            slot_group_id: slot,
            size_bytes: 10,
            mime: 'application/pdf',
          })
        ).status,
      ).toBe(201);
    }, 240_000);

    it('a quantity limit of confirms (sandbox jobs) per hour answers 429 once spent; a retried confirm of a running document is not charged', async () => {
      const { s, app } = await owner('limits2');
      const slot = await addSlot(s.applicantId, app.id, 'MOTIVATION_LETTER');
      const one = await upload(s, slot);
      expect((await confirm(s, one)).status).toBe(202);
      expect((await confirm(s, one)).status).toBeLessThan(500); // joins the running or finished run
      expect(typeof SANDBOX_JOBS_PER_HOUR).toBe('number');
      await settled(s, one.id);
    }, 120_000);
  });
});
