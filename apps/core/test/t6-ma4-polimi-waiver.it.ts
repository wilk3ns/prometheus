import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { runTx } from '@prometheus/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  type BlueprintCatalogOptions,
} from './support/blueprint-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { applyTranslationWaiverIn } from '../src/modules/apps/index.js';
import { KyselyValidationStore } from '../src/modules/vault/infra/kysely-validation-store.js';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { testIds } from './support/ids.js';

/**
 * [T6-M-A4][HUMAN-4][architect M-A3b C1 ruling 2] the PoliMi translation waiver on the real durable runtime. A prior-degree translation is
 * auto-WAIVED only when the programme lists the language AND the applicant's profile prior degree language AND a VALIDATED diploma's report all
 * name it; WF-02 (`applyEligible`) and a document link (`linkDocumentIn`) both apply it, and the readiness recompute follows in the same
 * transaction. Every row has its failing control: profile language, report language, a missing / unvalidated diploma, a programme that lists none.
 */
const TRANSLATION = 'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT';
/** The prior-degree slot: the only one whose DIPLOMA-class document is evidence of the degree's language (architect M-A4 C1 H-1). */
const DIPLOMA = 'BACHELOR_DIPLOMA_OR_ENROLLMENT';
/** Also reads as class DIPLOMA, but says nothing about the prior degree. */
const SCHOOL_CERT = 'HIGH_SCHOOL_CERT_FINAL';
const stages = (...codes: string[]) => ({
  stage_1: codes.map((code) => ({ code, mandatory: true })),
});

describe('[T6-M-A4][HUMAN-4] PoliMi translation waiver', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  let startedAt = '';
  beforeAll(async () => {
    startedAt = fileClock();
    h = await openHarness(
      { PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' },
      undefined,
      {
        blueprint: 'REAL',
        blueprintTuning: {
          pollMs: 200,
          stallAfterMs: 25_000,
          maxReRequests: 2,
          consolidateAfterMs: 180_000,
          cacheTtlSeconds: 60,
          stepRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
          noticeRetry: { maxAttempts: 2, intervalSeconds: 1, backoffRate: 1 },
        },
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    if (startedAt !== '') retireStateSince(startedAt);
    await h?.close();
  });
  const db = () => h.runtime.db;

  interface Setup {
    readonly profileLanguage: string;
    readonly catalog: BlueprintCatalogOptions;
    /** Seeded BEFORE WF-02 resolves (the `applyEligible` path). */
    readonly diploma?: DiplomaSeed;
    /** More documents seeded the same way (a school certificate beside the diploma). */
    readonly others?: readonly DiplomaSeed[];
  }
  interface DiplomaSeed {
    readonly status: string;
    readonly language: string | null;
    readonly docClass?: string;
    /** The slot type of the document (default: the prior-degree slot). */
    readonly type?: string;
  }

  /** Pays two orders' worth with WF-02 withheld, seeds the diploma, then lets WF-02 resolve; returns the application and its checklist. */
  const resolved = async (tag: string, o: Setup) => {
    const cat = await seedBlueprintCatalog(`${tag}${randomUUID().slice(0, 4)}`, o.catalog);
    const filler = await seedBlueprintCatalog(`fil${randomUUID().slice(0, 4)}`);
    const s = await c.buyer(tag);
    await seedBuyerProfile(h, s.applicantId, { priorLanguage: o.profileLanguage });
    const start = vi.spyOn(h.runtime.commerce.blueprint, 'start').mockResolvedValue();
    let placed;
    try {
      placed = await c.placeOrder(s, [cat.item, filler.item]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
    } finally {
      start.mockRestore();
    }
    const app = await db()
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', s.applicantId)
      .where('program_id', '=', cat.item.program_id)
      .executeTakeFirstOrThrow();
    if (o.diploma !== undefined) await seedDiploma(s.applicantId, o.diploma);
    for (const other of o.others ?? []) await seedDiploma(s.applicantId, other);
    await sql`UPDATE apps.application SET created_at = now() - interval '5 minutes' WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    await h.runtime.commerce.apps.restartSweep();
    await waitFor(
      'the verdict of WF-02',
      async () => {
        const row = await db()
          .selectFrom('apps.application')
          .select('status')
          .where('id', '=', app.id)
          .executeTakeFirstOrThrow();
        return row.status === 'PAID_RESOLVING_REQ' ? undefined : row;
      },
      30_000,
    );
    return { s, appId: app.id };
  };

  /** A document of the applicant with the report the vault would have stored (the status decides whether it counts). */
  const seedDiploma = async (applicantId: string, d: DiplomaSeed, slotGroupId?: string): Promise<string> => {
    const id = randomUUID();
    const slot = slotGroupId ?? randomUUID();
    if (slotGroupId === undefined)
      await db()
        .insertInto('apps.slot_group')
        .values({ id: slot, applicant_id: applicantId, requirement_code: `D_${slot.slice(0, 8)}` })
        .execute();
    const report = JSON.stringify({
      reason_codes: [],
      doc_class: d.docClass ?? 'DIPLOMA',
      ...(d.language === null ? {} : { instruction_language: d.language }),
    });
    adminSql(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, clean_blob, size_bytes, mime, validation_status, report_json, effects_done_at)
       VALUES ('${id}', '${applicantId}', '${slot}', '${d.type ?? DIPLOMA}', 'doc/${id}/c', 1000, 'application/pdf', '${d.status}', '${report}', now())`,
    );
    return id;
  };

  const checklist = (appId: string) =>
    db()
      .selectFrom('apps.checklist_item')
      .select(['requirement_code', 'status', 'waiver_reason', 'waived_by_admin_id', 'waived_at'])
      .where('application_id', '=', appId)
      .orderBy('requirement_code')
      .execute();
  const statusOf = async (appId: string) =>
    (
      await db()
        .selectFrom('apps.application')
        .select('status')
        .where('id', '=', appId)
        .executeTakeFirstOrThrow()
    ).status;
  const translation = async (appId: string) =>
    (await checklist(appId)).find((i) => i.requirement_code === TRANSLATION);

  const polimi: BlueprintCatalogOptions = {
    documentStages: stages(TRANSLATION),
    acceptedLanguagesWithoutTranslation: ['it', 'en', 'fr', 'es'],
  };

  it('[applyEligible] profile en + a VALIDATED diploma that says en + en listed: the translation is WAIVED by the system and the application is READY_TO_SUBMIT at once', async () => {
    const r = await resolved('pm-ok', {
      profileLanguage: 'en',
      catalog: polimi,
      diploma: { status: 'VALIDATED', language: 'en' },
    });
    expect(await translation(r.appId)).toMatchObject({
      status: 'WAIVED',
      waiver_reason: 'INSTRUCTION_LANGUAGE_ACCEPTED',
      waived_by_admin_id: null, // the system, not a person
    });
    expect((await translation(r.appId))?.waived_at).not.toBeNull();
    expect(await statusOf(r.appId)).toBe('READY_TO_SUBMIT');
  }, 120_000);

  it('[C-3][reviewer LOW-4] a PURGED diploma takes its system waiver with it: the purge re-evaluates in the SAME transaction, the translation is MISSING again and the READY application regresses; CONTROL: a waiver a HUMAN made is never touched', async () => {
    const r = await resolved('pm-c3', {
      profileLanguage: 'en',
      catalog: polimi,
      diploma: { status: 'VALIDATED', language: 'en' },
    });
    expect(await translation(r.appId)).toMatchObject({ status: 'WAIVED', waived_by_admin_id: null });
    expect(await statusOf(r.appId)).toBe('READY_TO_SUBMIT');
    const doc = await db()
      .selectFrom('vault.document')
      .select('id')
      .where('applicant_id', '=', r.s.applicantId)
      .where('document_type', '=', DIPLOMA)
      .executeTakeFirstOrThrow();
    // the application is abandoned (window + 270 d passed) so the retention purge may take the document; its clock has run out
    adminSql(
      `UPDATE apps.application SET official_deadline_at = now() - interval '300 days', updated_at = now() WHERE applicant_id = '${r.s.applicantId}';
       UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '3 hours') WHERE id = '${doc.id}'`,
    );
    const epoch = Number(
      adminSql(`SELECT extract(epoch FROM purge_after)::bigint FROM vault.document WHERE id = '${doc.id}'`),
    );
    expect(await new KyselyDocumentStore(db(), testIds()).purgeDue(doc.id, epoch)).toBe('PURGED');
    expect(await translation(r.appId)).toMatchObject({
      status: 'MISSING',
      waiver_reason: null,
      waived_at: null,
      waived_by_admin_id: null,
    });
    expect(await statusOf(r.appId)).toBe('COLLECTING_DOCS');

    // CONTROL: a human's waiver (an admin id, another reason) stays when its (unrelated) diploma is purged
    const human = await resolved('pm-c3h', {
      profileLanguage: 'en',
      catalog: polimi,
      diploma: { status: 'VALIDATED', language: 'en' },
    });
    const admin = randomUUID();
    adminSql(
      `INSERT INTO ops.admin_user (id, email, display_name, role) VALUES ('${admin}', 'c3.${admin.slice(0, 8)}@example.test', 'C3', 'OPS_MANAGER');
       UPDATE apps.checklist_item SET waived_by_admin_id = '${admin}', waiver_reason = 'OPS_DECISION' WHERE application_id = '${human.appId}' AND requirement_code = '${TRANSLATION}'`,
    );
    const humanDoc = await db()
      .selectFrom('vault.document')
      .select('id')
      .where('applicant_id', '=', human.s.applicantId)
      .where('document_type', '=', DIPLOMA)
      .executeTakeFirstOrThrow();
    adminSql(
      `UPDATE apps.application SET official_deadline_at = now() - interval '300 days', updated_at = now() WHERE applicant_id = '${human.s.applicantId}';
       UPDATE vault.document SET purge_after = date_trunc('second', now() - interval '3 hours') WHERE id = '${humanDoc.id}'`,
    );
    const humanEpoch = Number(
      adminSql(
        `SELECT extract(epoch FROM purge_after)::bigint FROM vault.document WHERE id = '${humanDoc.id}'`,
      ),
    );
    expect(await new KyselyDocumentStore(db(), testIds()).purgeDue(humanDoc.id, humanEpoch)).toBe('PURGED');
    expect(await translation(human.appId)).toMatchObject({ status: 'WAIVED', waived_by_admin_id: admin });
  }, 180_000);

  it('[C-3][L-6] the apply path has the status filter of the revert: a SUBMITTED application never has an open translation item newly waived', async () => {
    const r = await resolved('pm-l6', { profileLanguage: 'en', catalog: polimi });
    expect(await translation(r.appId)).toMatchObject({ status: 'MISSING' });
    await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'en' });
    // submitted: the checklist is frozen, whatever the facts say
    adminSql(`UPDATE apps.application SET status = 'SUBMITTED', updated_at = now() WHERE id = '${r.appId}'`);
    const waivedWhileSubmitted = await runTx(db(), 'DEFAULT', (trx) =>
      applyTranslationWaiverIn(trx, [r.appId]),
    );
    expect(waivedWhileSubmitted).toEqual([]);
    expect(await translation(r.appId)).toMatchObject({ status: 'MISSING' });
    // CONTROL: back in COLLECTING_DOCS the same facts waive it
    adminSql(
      `UPDATE apps.application SET status = 'COLLECTING_DOCS', updated_at = now() WHERE id = '${r.appId}'`,
    );
    const waived = await runTx(db(), 'DEFAULT', (trx) => applyTranslationWaiverIn(trx, [r.appId]));
    expect(waived).toEqual([r.appId]);
    expect(await translation(r.appId)).toMatchObject({ status: 'WAIVED' });
  }, 120_000);

  it('[H-1] an AZERBAIJANI school certificate beside an ENGLISH bachelor diploma does not block the waiver (only the prior-degree slot is read)', async () => {
    const r = await resolved('pm-az', {
      profileLanguage: 'en',
      catalog: polimi,
      diploma: { status: 'VALIDATED', language: 'en' },
      others: [{ status: 'VALIDATED', language: 'az', type: SCHOOL_CERT }],
    });
    expect(await translation(r.appId)).toMatchObject({ status: 'WAIVED', waived_by_admin_id: null });
    expect(await statusOf(r.appId)).toBe('READY_TO_SUBMIT');
  }, 120_000);

  it.each<[string, Setup, string]>([
    [
      'the profile says ru (the report says en)',
      { profileLanguage: 'ru', catalog: polimi, diploma: { status: 'VALIDATED', language: 'en' } },
      'profile',
    ],
    [
      'the diploma report says it while the profile says en (it is listed, but the two disagree)',
      { profileLanguage: 'en', catalog: polimi, diploma: { status: 'VALIDATED', language: 'it' } },
      'report',
    ],
    [
      'the diploma report states no language',
      { profileLanguage: 'en', catalog: polimi, diploma: { status: 'VALIDATED', language: null } },
      'silent',
    ],
    [
      'the only diploma is not VALIDATED (a doubt is no evidence)',
      { profileLanguage: 'en', catalog: polimi, diploma: { status: 'NEEDS_HUMAN_GLANCE', language: 'en' } },
      'unvalidated',
    ],
    [
      'the document says en but is not a diploma (a letter)',
      {
        profileLanguage: 'en',
        catalog: polimi,
        diploma: { status: 'VALIDATED', language: 'en', docClass: 'LETTER' },
      },
      'class',
    ],
    ['no diploma at all', { profileLanguage: 'en', catalog: polimi }, 'none'],
    [
      '[H-1] the only diploma-class document is an ENGLISH school certificate (not the prior degree) and the profile says en',
      {
        profileLanguage: 'en',
        catalog: polimi,
        diploma: { status: 'VALIDATED', language: 'en', type: SCHOOL_CERT },
      },
      'school',
    ],
    [
      '[injection] a crafted school certificate claims en while the profile says ru (the profile mismatch stays unwaived)',
      {
        profileLanguage: 'ru',
        catalog: polimi,
        diploma: { status: 'VALIDATED', language: 'en', type: SCHOOL_CERT },
      },
      'inject',
    ],
    [
      '[H-1] the diploma says en but is a document of another slot type than the prior-degree slot (a transcript), profile en',
      {
        profileLanguage: 'en',
        catalog: polimi,
        diploma: { status: 'VALIDATED', language: 'en', type: 'TRANSCRIPT_OF_RECORDS' },
      },
      'transcript',
    ],
    [
      'the programme lists no language (WUT-style): profile en and a diploma en change nothing',
      {
        profileLanguage: 'en',
        catalog: { documentStages: stages(TRANSLATION) },
        diploma: { status: 'VALIDATED', language: 'en' },
      },
      'unlisted',
    ],
    [
      'the programme lists other languages only',
      {
        profileLanguage: 'en',
        catalog: { documentStages: stages(TRANSLATION), acceptedLanguagesWithoutTranslation: ['it', 'fr'] },
        diploma: { status: 'VALIDATED', language: 'en' },
      },
      'other',
    ],
  ])(
    '[applyEligible] CONTROL: %s -> the translation stays MISSING and the application collects documents',
    async (_name, setup, tag) => {
      const r = await resolved(`pmc-${tag}`, setup);
      expect(await translation(r.appId)).toMatchObject({ status: 'MISSING', waiver_reason: null });
      expect(await statusOf(r.appId)).toBe('COLLECTING_DOCS');
    },
    120_000,
  );

  it('[linkDocumentIn] the diploma arrives AFTER the application resolved: its link waives the translation and moves the application to READY_TO_SUBMIT in the same transaction; a diploma that says it (control) does not', async () => {
    const link = (documentId: string) =>
      new KyselyValidationStore(db(), 'S', () => new Date()).link(documentId);
    const setup = {
      profileLanguage: 'en',
      catalog: { ...polimi, documentStages: stages(DIPLOMA, TRANSLATION) },
    };

    const ok = await resolved('pm-link', setup);
    expect(await statusOf(ok.appId)).toBe('COLLECTING_DOCS');
    expect((await translation(ok.appId))?.status).toBe('MISSING');
    const slot = await db()
      .selectFrom('apps.checklist_item')
      .select('slot_group_id')
      .where('application_id', '=', ok.appId)
      .where('requirement_code', '=', DIPLOMA)
      .executeTakeFirstOrThrow();
    const diploma = await seedDiploma(
      ok.s.applicantId,
      { status: 'VALIDATED', language: 'en' },
      slot.slot_group_id,
    );
    const out = await link(diploma);
    expect(out.readyApplicationIds).toContain(ok.appId);
    expect(await checklist(ok.appId)).toMatchObject([
      { requirement_code: DIPLOMA, status: 'VALIDATED' },
      { requirement_code: TRANSLATION, status: 'WAIVED', waiver_reason: 'INSTRUCTION_LANGUAGE_ACCEPTED' },
    ]);
    expect(await statusOf(ok.appId)).toBe('READY_TO_SUBMIT');

    const control = await resolved('pm-link-c', setup);
    const slotC = await db()
      .selectFrom('apps.checklist_item')
      .select('slot_group_id')
      .where('application_id', '=', control.appId)
      .where('requirement_code', '=', DIPLOMA)
      .executeTakeFirstOrThrow();
    const wrong = await seedDiploma(
      control.s.applicantId,
      { status: 'VALIDATED', language: 'it' },
      slotC.slot_group_id,
    );
    await link(wrong);
    expect((await translation(control.appId))?.status).toBe('MISSING');
    expect(await statusOf(control.appId)).toBe('COLLECTING_DOCS'); // the diploma validated, the translation is still due
  }, 180_000);

  it('a translation that was already VALIDATED or WAIVED is never touched again (the UPDATE excludes both), and the waiver is idempotent', async () => {
    const r = await resolved('pm-idem', {
      profileLanguage: 'en',
      catalog: polimi,
      diploma: { status: 'VALIDATED', language: 'en' },
    });
    const first = await translation(r.appId);
    expect(first?.status).toBe('WAIVED');
    const link = (documentId: string) =>
      new KyselyValidationStore(db(), 'S', () => new Date()).link(documentId);
    const another = await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'en' });
    await link(another); // its slot group has no checklist item: nothing moves
    expect(await translation(r.appId)).toEqual(first);
  }, 120_000);

  describe('[architect M-A4 C1 M-4] a system waiver whose basis is gone is reverted; nothing else is', () => {
    const reevaluate = (appId: string) =>
      runTx(db(), 'DEFAULT', (trx) => applyTranslationWaiverIn(trx, [appId]));
    const waived = (tag: string) =>
      resolved(tag, {
        profileLanguage: 'en',
        catalog: polimi,
        diploma: { status: 'VALIDATED', language: 'en' },
      });

    it('[linkDocumentIn] a second VALIDATED diploma that contradicts the first reverts the waiver to MISSING and the application falls back to COLLECTING_DOCS', async () => {
      const r = await resolved('pm-rev', {
        profileLanguage: 'en',
        catalog: { ...polimi, documentStages: stages(DIPLOMA, TRANSLATION) },
      });
      const slot = await db()
        .selectFrom('apps.checklist_item')
        .select('slot_group_id')
        .where('application_id', '=', r.appId)
        .where('requirement_code', '=', DIPLOMA)
        .executeTakeFirstOrThrow();
      const link = (documentId: string) =>
        new KyselyValidationStore(db(), 'S', () => new Date()).link(documentId);
      await link(
        await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'en' }, slot.slot_group_id),
      );
      expect((await translation(r.appId))?.status).toBe('WAIVED');
      expect(await statusOf(r.appId)).toBe('READY_TO_SUBMIT');
      await link(
        await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'it' }, slot.slot_group_id),
      );
      expect(await translation(r.appId)).toMatchObject({
        status: 'MISSING',
        waiver_reason: null,
        waived_at: null,
        waived_by_admin_id: null,
      });
      expect(await statusOf(r.appId)).toBe('COLLECTING_DOCS');
    }, 180_000);

    it('a reverted waiver whose item has a linked document becomes NEEDS_REVISION (not MISSING)', async () => {
      const r = await waived('pm-rev-l');
      const doc = await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'en' });
      adminSql(
        `UPDATE apps.checklist_item SET linked_document_id = '${doc}' WHERE application_id = '${r.appId}' AND requirement_code = '${TRANSLATION}'`,
      );
      await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'it' });
      expect(await reevaluate(r.appId)).toEqual([r.appId]);
      expect(await translation(r.appId)).toMatchObject({ status: 'NEEDS_REVISION', waiver_reason: null });
    }, 120_000);

    it('CONTROL: the rule still holds -> nothing is reverted and nothing is reported', async () => {
      const r = await waived('pm-rev-ok');
      expect(await reevaluate(r.appId)).toEqual([]);
      expect((await translation(r.appId))?.status).toBe('WAIVED');
    }, 120_000);

    it("CONTROL: an ADMIN's waiver (waived_by_admin_id set) is never reverted, whatever the diplomas say", async () => {
      const r = await waived('pm-rev-a');
      const admin = randomUUID();
      adminSql(
        `INSERT INTO ops.admin_user (id, email, display_name, role, status, refund_cap_eur_cents)
         VALUES ('${admin}', 'waiver.${admin}@example.test', 'Test', 'OPS_MANAGER', 'ACTIVE', NULL);
         UPDATE apps.checklist_item SET waived_by_admin_id = '${admin}' WHERE application_id = '${r.appId}' AND requirement_code = '${TRANSLATION}'`,
      );
      await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'it' });
      expect(await reevaluate(r.appId)).toEqual([]);
      expect(await translation(r.appId)).toMatchObject({ status: 'WAIVED', waived_by_admin_id: admin });
    }, 120_000);

    it('CONTROL: a SUBMITTED application is frozen: its waiver stays', async () => {
      const r = await waived('pm-rev-s');
      adminSql(
        `SET session_replication_role = replica; UPDATE apps.application SET status = 'SUBMITTED' WHERE id = '${r.appId}'`,
      );
      await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'it' });
      expect(await reevaluate(r.appId)).toEqual([]);
      expect((await translation(r.appId))?.status).toBe('WAIVED');
    }, 120_000);

    it('[reviewer LOW-1] CONTROL: a swap-locked application is frozen too (as syncReadinessIn treats it): its waiver stays', async () => {
      const r = await waived('pm-rev-l');
      adminSql(`UPDATE apps.application SET swap_locked_at = now() WHERE id = '${r.appId}'`);
      await seedDiploma(r.s.applicantId, { status: 'VALIDATED', language: 'it' });
      expect(await reevaluate(r.appId)).toEqual([]);
      expect((await translation(r.appId))?.status).toBe('WAIVED');
    }, 120_000);
  });
});
