import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { FieldDigester, verifyComplianceChains } from '../src/modules/compliance/index.js';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import {
  seedBlueprintCatalog,
  seedBuyerProfile,
  waitFor,
  type BlueprintCatalog,
} from './support/blueprint-it.js';
import { submitConfirmation } from './support/submit-confirmation.js';

/**
 * [T5-M-C][gate 8][ENG-T5 5.4][TECH_CONSULT-13 carry 3, 5] the Stage 6 pack APIs against the real stack: GET never locks the
 * swap, the pack locks it once, mark-submitted writes the WORM row (digests only, chain verifies) and cancels the deadline
 * timers, reminders and decision drive the retention clock, and the portal reminder fires once per week.
 */
describe('[T5-M-C][gate 8] Stage 6 guided self-submission', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;
  const digester = () =>
    new FieldDigester(
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'compliance_digest_key'), 'utf8').trim(),
    );

  beforeAll(async () => {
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
      },
    );
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });

  const api = (
    s: Session,
    method: string,
    path: string,
    body?: unknown,
    idem = method !== 'GET' && method !== 'PATCH',
  ) =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(idem ? { idem: true } : {}),
    });

  /** A buyer with ONE focus application in COLLECTING_DOCS (DEEP catalog) and a filler that is closed so it never blocks. */
  async function buyer(tag: string, over: { sendsEmail?: boolean } = {}) {
    const cat: BlueprintCatalog = await seedBlueprintCatalog(`s6${tag}${randomUUID().slice(0, 4)}`);
    if (over.sendsEmail === true)
      adminSql(
        `UPDATE wiki.university SET sends_email_notifications = true WHERE id = '${cat.universityId}'`,
      );
    const filler = await seedBlueprintCatalog(`s6f${randomUUID().slice(0, 4)}`);
    const s = await c.buyer(`s6-${tag}`);
    await seedBuyerProfile(h, s.applicantId);
    const placed = await c.placeOrder(s, [cat.item, filler.item]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const rows = await waitFor('both applications resolved', async () => {
      const r = await db()
        .selectFrom('apps.application')
        .selectAll()
        .where('applicant_id', '=', s.applicantId)
        .execute();
      return r.length === 2 && r.every((x) => x.status === 'COLLECTING_DOCS') ? r : undefined;
    });
    const app = rows.find((r) => r.program_id === cat.item.program_id);
    const other = rows.find((r) => r.id !== app?.id);
    if (app === undefined || other === undefined) throw new Error('applications missing');
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE' WHERE id = ${other.id}::uuid`.execute(
      db(),
    );
    return { s, cat, app, other };
  }
  const ready = async (appId: string) => {
    await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${appId}::uuid AND is_mandatory`.execute(
      db(),
    );
    await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${appId}::uuid`.execute(db());
  };
  const row = (id: string) =>
    db().selectFrom('apps.application').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const timers = (id: string) =>
    db()
      .selectFrom('apps.due_timer')
      .select(['kind', 'cancelled_at', 'dedupe_key', 'fired_at', 'run_at', 'id'])
      .where('target_id', '=', id)
      .execute();

  it('GET list / detail return the blueprint, checklist, portal fields and NEVER set swap_locked_at; a foreign id is a 404', async () => {
    const { s, app } = await buyer('get');
    const list = await api(s, 'GET', '/applications');
    expect(list.status).toBe(200);
    const detail = await api(s, 'GET', `/applications/${app.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      id: app.id,
      status: 'COLLECTING_DOCS',
      portal_url: 'https://portal.example.edu.tr/apply',
      sends_email_notifications: false,
      swap_locked_at: null,
      portal_reminders_enabled: true,
      submitted_at: null,
    });
    const lines = detail.body['checklist'] as Array<{ slot_group_id: string; requirement_code: string }>;
    expect(lines.length).toBeGreaterThanOrEqual(2);
    // a client can only upload into a slot group it was told about: every line names the one the vault routes take
    const groups = await db()
      .selectFrom('apps.slot_group')
      .select(['id', 'requirement_code'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    for (const line of lines)
      expect(groups.find((g) => g.id === line.slot_group_id)?.requirement_code).toBe(line.requirement_code);
    expect(detail.body['blueprint']).toBeTruthy();
    expect((await row(app.id)).swap_locked_at).toBeNull();
    const stranger = await c.buyer('s6-stranger');
    expect((await api(stranger, 'GET', `/applications/${app.id}`)).status).toBe(404);
    expect((await api(stranger, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(404);
    expect(((await api(stranger, 'GET', '/applications')).body['applications'] as unknown[]).length).toBe(0);
  }, 120_000);

  it('submission-pack needs READY_TO_SUBMIT (409), then sets swap_locked_at ONCE (a replay keeps it) and a swap is 409 SWAP_LOCKED', async () => {
    const { s, app, cat } = await buyer('pack');
    expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(409);
    expect((await row(app.id)).swap_locked_at).toBeNull();
    await ready(app.id);
    const first = await api(s, 'POST', `/applications/${app.id}/submission-pack`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const lockedAt = (await row(app.id)).swap_locked_at;
    expect(lockedAt).not.toBeNull();
    expect(first.body['manifest']).toEqual([]); // no validated documents are linked in this seed: the manifest lists linked documents only
    const second = await api(s, 'POST', `/applications/${app.id}/submission-pack`);
    expect(second.status).toBe(200);
    expect((await row(app.id)).swap_locked_at?.getTime()).toBe(lockedAt?.getTime());
    await c.eligible(s.applicantId, [cat.item]);
    const swap = await api(s, 'POST', `/applications/${app.id}/swap`, {
      new_program_id: cat.item.program_id,
      admission_season: cat.item.admission_season,
    });
    expect([swap.status, swap.body['code']]).toEqual([409, 'SWAP_LOCKED']);
  }, 120_000);

  it('mark-submitted: SUBMITTED + submitted_at + swap_locked_at, deadline timers cancelled, PORTAL_CHECK_7D armed (university sends no mail), WORM row holds digests only and the chain verifies', async () => {
    const { s, app } = await buyer('submit');
    await ready(app.id);
    expect(
      (
        await api(s, 'POST', `/applications/${app.id}/mark-submitted`, {
          confirmation: submitConfirmation(),
          receipt_document_id: randomUUID(),
        })
      ).status,
    ).toBe(404);
    const ref = 'PORTAL-REF-8841-SECRET';
    const res = await api(s, 'POST', `/applications/${app.id}/mark-submitted`, {
      confirmation: submitConfirmation(),
      external_application_ref: ref,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'SUBMITTED', portal_check_scheduled: true });
    const a = await row(app.id);
    expect(a.status).toBe('SUBMITTED');
    expect(a.submitted_at).not.toBeNull();
    expect(a.swap_locked_at).not.toBeNull();
    expect(a.external_application_ref).toBe(ref);
    const t = await timers(app.id);
    expect(
      t
        .filter((x) => x.kind.startsWith('DEADLINE') || x.kind === 'APP_DEADLINE')
        .every((x) => x.cancelled_at !== null),
    ).toBe(true);
    expect(t.filter((x) => x.kind === 'PORTAL_CHECK_7D' && x.cancelled_at === null)).toHaveLength(1);
    // the WORM row (items_json: application id + KEYED digests; the raw reference and the raw snapshot never enter it)
    const log = await db()
      .selectFrom('compliance.checkout_attestation_log')
      .selectAll()
      .where('kind', '=', 'STAGE6_SUBMITTED')
      .where('order_id', '=', a.order_id)
      .executeTakeFirstOrThrow();
    const text = JSON.stringify(log.items_json);
    expect(text).not.toContain(ref);
    expect(text).not.toContain('profile_version');
    expect(log.items_json).toEqual([
      {
        application_id: app.id,
        snapshot_digest: digester().digest('matched_profile_snapshot', a.matched_profile_snapshot_json),
        // the legal checkbox as ticked: the key and the hash of the verbatim text shown (the text itself is in @prometheus/copy)
        confirmation_copy_key: submitConfirmation().copy_key,
        confirmation_text_sha256: submitConfirmation().copy_sha256,
        external_application_ref_digest: digester().digest('external_application_ref', ref),
      },
    ]);
    for (const report of await verifyComplianceChains(h.runtime.commerce.compliance, digester()))
      expect(report.ok, JSON.stringify(report)).toBe(true);
    // a second mark-submitted is a conflict, not a second WORM row
    expect(
      (await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() }))
        .status,
    ).toBe(409);
    const rows = await db()
      .selectFrom('compliance.checkout_attestation_log')
      .select('id')
      .where('kind', '=', 'STAGE6_SUBMITTED')
      .where('order_id', '=', a.order_id)
      .execute();
    expect(rows).toHaveLength(1);
  }, 120_000);

  it('mark-submitted from COLLECTING_DOCS needs every mandatory item validated (409 otherwise); a university that e-mails its applicants gets NO portal reminder', async () => {
    const { s, app } = await buyer('open');
    const open = await api(s, 'POST', `/applications/${app.id}/mark-submitted`, {
      confirmation: submitConfirmation(),
    });
    expect([open.status, open.body['code']]).toEqual([409, 'STATE_CONFLICT']);
    expect((await row(app.id)).status).toBe('COLLECTING_DOCS');
    const mail = await buyer('mail', { sendsEmail: true });
    await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${mail.app.id}::uuid AND is_mandatory`.execute(
      db(),
    );
    const done = await api(mail.s, 'POST', `/applications/${mail.app.id}/mark-submitted`, {
      confirmation: submitConfirmation(),
    });
    expect(done.body).toMatchObject({ status: 'SUBMITTED', portal_check_scheduled: false });
    expect((await timers(mail.app.id)).filter((x) => x.kind === 'PORTAL_CHECK_7D')).toEqual([]);
  }, 120_000);

  it('M2 barrier: an OPEN SWAP_DELTA order for the application blocks the pack and mark-submitted (409), and nothing is locked', async () => {
    const { s, app } = await buyer('delta');
    await ready(app.id);
    const delta = randomUUID();
    await sql`INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime,
        list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, order_kind, swap_from_order_item_id, swap_target_application_id)
      SELECT ${delta}::uuid, 'PRM-2026-' || upper(substr(md5(${delta}), 1, 10)), season_code, catalog_used, '{}'::jsonb, repeat('a', 64), 'PENDING_PAYMENT', tax_jurisdiction, az_vat_regime,
        100, 100, 100, now() + interval '1 hour', 'SWAP_DELTA', order_item_id, id FROM (
          SELECT a.order_item_id, a.id, o.season_code, o.catalog_used, o.tax_jurisdiction, o.az_vat_regime FROM apps.application a JOIN commerce."order" o ON o.id = a.order_id WHERE a.id = ${app.id}::uuid) x`.execute(
      db(),
    );
    expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(409);
    expect(
      (await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() }))
        .status,
    ).toBe(409);
    expect((await row(app.id)).swap_locked_at).toBeNull();
    await sql`UPDATE commerce."order" SET status = 'CANCELLED' WHERE id = ${delta}::uuid`.execute(db());
    expect((await api(s, 'POST', `/applications/${app.id}/submission-pack`)).status).toBe(200);
  }, 120_000);

  it('reminders PATCH: off cancels PORTAL_CHECK_7D, on re-arms exactly one; the timer fires ONE notice and re-arms the next week; muted fires into nothing', async () => {
    const { s, app } = await buyer('remind');
    await ready(app.id);
    await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() });
    const live = async () =>
      (await timers(app.id)).filter(
        (x) => x.kind === 'PORTAL_CHECK_7D' && x.cancelled_at === null && x.fired_at === null,
      );
    expect(await live()).toHaveLength(1);
    expect(
      (await api(s, 'PATCH', `/applications/${app.id}/reminders`, { portal_reminders_enabled: false })).body,
    ).toMatchObject({ portal_reminders_enabled: false, portal_check_scheduled: false });
    expect(await live()).toHaveLength(0);
    expect(
      (await api(s, 'PATCH', `/applications/${app.id}/reminders`, { portal_reminders_enabled: true })).body,
    ).toMatchObject({ portal_check_scheduled: true });
    expect(
      (await api(s, 'PATCH', `/applications/${app.id}/reminders`, { portal_reminders_enabled: true })).body,
    ).toMatchObject({ portal_check_scheduled: true });
    expect(await live()).toHaveLength(1); // idempotent: one pending timer
    const [pending] = await live();
    await sql`UPDATE apps.due_timer SET run_at = now() - interval '1 second' WHERE id = ${pending?.id ?? ''}::uuid`.execute(
      db(),
    );
    const out = await h.runtime.commerce.dueTimers.runDueTimersNow(new Date());
    expect(out.failed).toBe(0);
    const next = await live();
    expect(next).toHaveLength(1);
    expect(next[0]?.dedupe_key).toBe(
      `portal-check:${app.id}:${(await timers(app.id)).filter((x) => x.kind === 'PORTAL_CHECK_7D').length}`,
    );
    // muted: the pending one fires into nothing (no notice workflow), and nothing is re-armed
    await api(s, 'PATCH', `/applications/${app.id}/reminders`, { portal_reminders_enabled: false });
    expect(await live()).toHaveLength(0);
  }, 120_000);

  it('decision: SUBMITTED -> DECISION_RECEIVED, PORTAL_CHECK_7D cancelled; only when EVERY active application has a final answer the retention clock starts (+180 d if any ACCEPTED, else +90 d); WAITLISTED is not final', async () => {
    const { s, app, other } = await buyer('decide');
    await ready(app.id);
    await sql`UPDATE apps.application SET status = 'COLLECTING_DOCS' WHERE id = ${other.id}::uuid`.execute(
      db(),
    ); // an active sibling
    await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() });
    const slot = await db()
      .insertInto('apps.slot_group')
      .values({ id: randomUUID(), applicant_id: s.applicantId, requirement_code: 'TRANSCRIPT_RET' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const docId = randomUUID();
    await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, clean_blob, validation_status)
              VALUES (${docId}::uuid, ${s.applicantId}::uuid, ${slot.id}::uuid, 'TRANSCRIPT_OF_RECORDS', 10, 'application/pdf', ${`doc/${docId}/c`}, 'VALIDATED')`.execute(
      db(),
    );
    const early = await api(s, 'POST', `/applications/${app.id}/decision`, { decision_outcome: 'ACCEPTED' });
    expect(early.body).toMatchObject({
      status: 'DECISION_RECEIVED',
      decision_outcome: 'ACCEPTED',
      purge_after: null,
    }); // the sibling is still active
    expect(
      (await timers(app.id)).filter(
        (x) => x.kind === 'PORTAL_CHECK_7D' && x.cancelled_at === null && x.fired_at === null,
      ),
    ).toEqual([]);
    expect(
      (await api(s, 'POST', `/applications/${app.id}/decision`, { decision_outcome: 'REJECTED' })).status,
    ).toBe(409);
    // the sibling finishes: submitted, then decided WAITLISTED (not final) -> still no clock
    await sql`UPDATE apps.application SET status = 'SUBMITTED' WHERE id = ${other.id}::uuid`.execute(db());
    const waitlisted = await api(s, 'POST', `/applications/${other.id}/decision`, {
      decision_outcome: 'WAITLISTED',
    });
    expect(waitlisted.body['purge_after']).toBeNull();
    expect(
      (
        await db()
          .selectFrom('vault.document')
          .select('purge_after')
          .where('id', '=', docId)
          .executeTakeFirstOrThrow()
      ).purge_after,
    ).toBeNull();
    // [TC-14 MEDIUM-3] the waitlist is resolved to a final answer DIRECTLY: DECISION_RECEIVED / WAITLISTED is a valid origin
    const final = await api(s, 'POST', `/applications/${other.id}/decision`, {
      decision_outcome: 'REJECTED',
    });
    expect(final.status, JSON.stringify(final.body)).toBe(200);
    expect(final.body['decision_outcome']).toBe('REJECTED');
    const purge = new Date(String(final.body['purge_after']));
    const days = (purge.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(179);
    expect(days).toBeLessThan(181); // an ACCEPTED outcome among them: 180 days
    // [TC-14 MEDIUM-2] `decide` reports the date but writes NO vault row: the clock is the vault's WF-21 sweep
    const clock = () =>
      db()
        .selectFrom('vault.document')
        .select('purge_after')
        .where('id', '=', docId)
        .executeTakeFirstOrThrow();
    expect((await clock()).purge_after).toBeNull();
    await h.runtime.vault.retentionSweep();
    expect((await clock()).purge_after?.getTime()).toBe(purge.getTime());
    // control: a decided (final) application cannot be decided again; a first WAITLISTED -> ACCEPTED on its own sets the +180 d clock
    expect(
      (await api(s, 'POST', `/applications/${other.id}/decision`, { decision_outcome: 'ACCEPTED' })).status,
    ).toBe(409);
  }, 120_000);

  it('[TC-14 MEDIUM-3] WAITLISTED -> ACCEPTED: a waitlisted application is decided again and, with every active application final, the sweep starts the +180 d clock; WAITLISTED alone starts none (control)', async () => {
    const { s, app } = await buyer('waitlist');
    await ready(app.id);
    await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() });
    const slot = await db()
      .insertInto('apps.slot_group')
      .values({ id: randomUUID(), applicant_id: s.applicantId, requirement_code: 'TRANSCRIPT_WL' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const docId = randomUUID();
    await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, clean_blob, validation_status)
              VALUES (${docId}::uuid, ${s.applicantId}::uuid, ${slot.id}::uuid, 'TRANSCRIPT_OF_RECORDS', 10, 'application/pdf', ${`doc/${docId}/c`}, 'VALIDATED')`.execute(
      db(),
    );
    const wl = await api(s, 'POST', `/applications/${app.id}/decision`, { decision_outcome: 'WAITLISTED' });
    expect(wl.body['purge_after']).toBeNull();
    await h.runtime.vault.retentionSweep();
    expect(
      (
        await db()
          .selectFrom('vault.document')
          .select('purge_after')
          .where('id', '=', docId)
          .executeTakeFirstOrThrow()
      ).purge_after,
    ).toBeNull();
    const accepted = await api(s, 'POST', `/applications/${app.id}/decision`, {
      decision_outcome: 'ACCEPTED',
    });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const purge = new Date(String(accepted.body['purge_after']));
    expect((purge.getTime() - Date.now()) / 86_400_000).toBeGreaterThan(179);
    await h.runtime.vault.retentionSweep();
    expect(
      (
        await db()
          .selectFrom('vault.document')
          .select('purge_after')
          .where('id', '=', docId)
          .executeTakeFirstOrThrow()
      ).purge_after?.getTime(),
    ).toBe(purge.getTime());
  }, 120_000);

  it('WF-21 retention backstop: a clock expired more than an hour ago deletes the row (the outbox then erases the objects); a clock inside that hour or in the future moves nothing (controls)', async () => {
    const { s } = await buyer('purge');
    const slot = await db()
      .insertInto('apps.slot_group')
      .values({ id: randomUUID(), applicant_id: s.applicantId, requirement_code: 'PURGE_IT' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const mk = async (purgeAfter: string) => {
      const id = randomUUID();
      await sql`INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, clean_blob, preview_blob, extracted_text, validation_status, purge_after)
                VALUES (${id}::uuid, ${s.applicantId}::uuid, ${slot.id}::uuid, 'TRANSCRIPT_OF_RECORDS', 10, 'application/pdf', ${`doc/${id}/c`}, ${`doc/${id}/p`}, 'secret text', 'VALIDATED', date_trunc('second', ${purgeAfter}::timestamptz))`.execute(
        db(),
      );
      return id;
    };
    // no live application protects the documents (a live one clears an expired clock instead: TC-17 M-3, t5-mc-premerge.it)
    // (the application last changed days ago: the recompute pass, which only looks at recently changed applicants, leaves the hand-set clocks alone)
    await sql`UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', updated_at = now() - interval '3 days' WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    const due = await mk(new Date(Date.now() - 2 * 3_600_000).toISOString());
    const justExpired = await mk(new Date(Date.now() - 1_000).toISOString());
    const later = await mk(new Date(Date.now() + 86_400_000).toISOString());
    const out = await h.runtime.vault.retentionSweep();
    expect(out.purged).toBeGreaterThanOrEqual(1);
    const get = (id: string) =>
      db().selectFrom('vault.document').select(['clean_blob']).where('id', '=', id).executeTakeFirst();
    expect(await get(due)).toBeUndefined();
    expect((await get(justExpired))?.clean_blob).not.toBeNull(); // the hour lets the DUE timer win on a healthy system
    expect((await get(later))?.clean_blob).not.toBeNull();
    const queued = await db()
      .selectFrom('vault.blob_erasure_queue')
      .select('object_key')
      .where('object_key', 'in', [`doc/${due}/c`, `doc/${due}/p`])
      .execute();
    expect(queued.map((q) => q.object_key).sort()).toEqual([`doc/${due}/c`, `doc/${due}/p`]);
  }, 120_000);
});
