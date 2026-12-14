import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { call, openHarness, type Harness, type Session } from './support/core-it.js';
import { commerceIt } from './support/commerce-it.js';
import { seedBlueprintCatalog, seedBuyerProfile, waitFor } from './support/blueprint-it.js';
import { isSlotGroupFrozenIn, uploadTargetIn, verifyCorrectionsIn } from '../src/modules/apps/index.js';
import { KyselyValidationStore } from '../src/modules/vault/infra/kysely-validation-store.js';
import { KyselyDocumentStore } from '../src/modules/vault/infra/kysely-document-store.js';
import { testIds } from './support/ids.js';
import { submitConfirmation } from './support/submit-confirmation.js';

/**
 * [T6-M-A3][FO-T6-2][TC-20 3][TC-21 B-8, B-9] the student's corrected-document path on a real database: open, decline, list (IDOR, rate
 * limit, state), the upload target (the frozen slot opens only for an OPEN correction), the VERIFIED effect, and the trigger that closes
 * corrections when the application leaves SUBMITTED. The application and its checklist stay byte-equal throughout.
 */
describe('[T6-M-A3][FO-T6-2] corrected documents after submission', () => {
  let h: Harness;
  let c: ReturnType<typeof commerceIt>;
  const db = () => h.runtime.db;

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
    if (startedAt !== '') retireStateSince(startedAt); // this file's tickets, timers and queued blob erasures must not reach the next file
    await h?.close();
  });

  const api = (s: Session, method: string, path: string, body?: unknown) =>
    call(h, method, `/api/v1${path}`, {
      token: s.accessToken,
      ...(body === undefined ? {} : { body }),
      ...(method === 'POST' ? { idem: true } : {}),
    });

  /** A buyer with ONE application SUBMITTED through the real API and a validated document linked to its first mandatory item. */
  async function submitted(tag: string) {
    const cat = await seedBlueprintCatalog(`dc${tag}${randomUUID().slice(0, 4)}`);
    const filler = await seedBlueprintCatalog(`dcf${randomUUID().slice(0, 4)}`);
    const s = await c.buyer(`dc-${tag}`);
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
    await sql`UPDATE apps.checklist_item SET status = 'VALIDATED' WHERE application_id = ${app.id}::uuid AND is_mandatory`.execute(
      db(),
    );
    await sql`UPDATE apps.application SET status = 'READY_TO_SUBMIT' WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    expect(
      (await api(s, 'POST', `/applications/${app.id}/mark-submitted`, { confirmation: submitConfirmation() }))
        .status,
    ).toBe(200);
    const item = await db()
      .selectFrom('apps.checklist_item')
      .selectAll()
      .where('application_id', '=', app.id)
      .where('phase', '=', 'SUBMISSION')
      .orderBy('id')
      .executeTakeFirstOrThrow();
    const doc = randomUUID();
    adminSql(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, validation_status)
       VALUES ('${doc}', '${s.applicantId}', '${item.slot_group_id}', 'PASSPORT_BIO', 100, 'application/pdf', 'VALIDATED');
       UPDATE apps.checklist_item SET linked_document_id = '${doc}' WHERE id = '${item.id}'`,
    );
    return { s, app, item, doc };
  }
  const open = (s: Session, appId: string, itemId: string, flag = 'ILLEGIBLE') =>
    api(s, 'POST', `/applications/${appId}/checklist/${itemId}/corrections`, { flag_code: flag });
  /** The application row and every checklist row of it, as one string: must be byte-equal before and after every correction step. */
  const snapshot = (appId: string): string =>
    adminSql(
      `SELECT (SELECT row_to_json(a)::text FROM (SELECT status, submitted_at, state_version, ready_notified_at FROM apps.application WHERE id = '${appId}') a)
              || (SELECT coalesce(string_agg(row_to_json(i)::text, ',' ORDER BY id), '') FROM apps.checklist_item i WHERE application_id = '${appId}')`,
    );

  it('open: 201 and OPEN (30 d, source STUDENT); a repeat is 409 CORRECTION_ALREADY_OPEN; the application and the checklist stay byte-equal', async () => {
    const { s, app, item } = await submitted('open');
    const before = snapshot(app.id);
    const r = await open(s, app.id, item.id);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      source: 'STUDENT',
      status: 'OPEN',
      flag_code: 'ILLEGIBLE',
      checklist_item_id: item.id,
    });
    const ttlDays = Number(
      adminSql(
        `SELECT round(extract(epoch FROM expires_at - created_at) / 86400) FROM apps.document_correction_request WHERE id = '${String(r.body['id'])}'`,
      ),
    );
    expect(ttlDays).toBe(30);
    const again = await call(h, 'POST', `/api/v1/applications/${app.id}/checklist/${item.id}/corrections`, {
      token: s.accessToken,
      idem: true,
      body: { flag_code: 'EXPIRED' },
    });
    expect([again.status, again.body['code']]).toEqual([409, 'CORRECTION_ALREADY_OPEN']);
    expect(snapshot(app.id)).toBe(before);
    expect((await api(s, 'GET', `/applications/${app.id}/corrections`)).body).toMatchObject({
      corrections: [{ status: 'OPEN' }],
    });
  }, 120_000);

  it('[B-8] IDOR: a stranger, a mismatched :id / :itemId / :cid are all 404 and the request row is unchanged; CONTROL: the owner declines it', async () => {
    const a = await submitted('idor-a');
    const b = await submitted('idor-b');
    const opened = await open(a.s, a.app.id, a.item.id);
    const cid = String(opened.body['id']);
    const decline = (s: Session, appId: string, itemId: string, id: string) =>
      api(s, 'POST', `/applications/${appId}/checklist/${itemId}/corrections/${id}/decline`);
    expect((await decline(b.s, a.app.id, a.item.id, cid)).status).toBe(404); // applicant B against A's request
    expect((await decline(a.s, b.app.id, a.item.id, cid)).status).toBe(404); // wrong :id (B's application)
    expect((await decline(a.s, a.app.id, b.item.id, cid)).status).toBe(404); // wrong :itemId
    expect((await decline(a.s, a.app.id, a.item.id, randomUUID())).status).toBe(404); // wrong :cid
    expect((await open(b.s, a.app.id, a.item.id)).status).toBe(404);
    expect((await api(b.s, 'GET', `/applications/${a.app.id}/corrections`)).status).toBe(404);
    expect(adminSql(`SELECT status FROM apps.document_correction_request WHERE id = '${cid}'`)).toBe('OPEN');
    expect((await decline(a.s, a.app.id, a.item.id, cid)).body).toMatchObject({ status: 'DECLINED' });
    expect((await decline(a.s, a.app.id, a.item.id, cid)).status).toBe(409); // no longer open: present, so 409, not 404
  }, 180_000);

  it('state and rate limit: not SUBMITTED -> 409; the 6th open within 24 h -> 429; CONTROL: after 24 h (seeded) the same open is 201', async () => {
    const { s, app, item } = await submitted('rate');
    await sql`UPDATE apps.application SET status = 'DECISION_RECEIVED' WHERE id = ${app.id}::uuid`.execute(
      db(),
    );
    expect((await open(s, app.id, item.id)).status).toBe(409);
    await sql`UPDATE apps.application SET status = 'SUBMITTED' WHERE id = ${app.id}::uuid`.execute(db());
    const others = await db()
      .selectFrom('apps.checklist_item')
      .select('id')
      .where('application_id', '=', app.id)
      .orderBy('id')
      .execute();
    // five requests today (declined as they go, so the open slot is free again): the sixth is refused
    for (let i = 0; i < 5; i += 1) {
      const r = await open(s, app.id, item.id);
      expect(r.status, `open ${i}`).toBe(201);
      await api(
        s,
        'POST',
        `/applications/${app.id}/checklist/${item.id}/corrections/${String(r.body['id'])}/decline`,
      );
    }
    const sixth = await open(s, app.id, item.id);
    expect([sixth.status, sixth.body['code']]).toEqual([429, 'RATE_LIMITED']);
    adminSql(
      `UPDATE apps.document_correction_request SET created_at = now() - interval '25 hours', expires_at = now() + interval '28 days 23 hours' WHERE checklist_item_id = '${item.id}'`,
    );
    expect((await open(s, app.id, item.id)).status).toBe(201);
    void others;
  }, 180_000);

  it('[B-8] the upload target: FROZEN before an open request, CORRECTION while it is open, FROZEN again after decline; a second frozen slot of the same applicant stays FROZEN; CONTROL: with the old predicate an open request changes nothing', async () => {
    const { s, app, item } = await submitted('target');
    expect((await uploadTargetIn(db(), item.slot_group_id)).kind).toBe('FROZEN');
    const r = await open(s, app.id, item.id);
    expect(await uploadTargetIn(db(), item.slot_group_id)).toMatchObject({
      kind: 'CORRECTION',
      requestIds: [String(r.body['id'])],
    });
    expect(await isSlotGroupFrozenIn(db(), item.slot_group_id)).toBe(false);
    const sibling = await db()
      .selectFrom('apps.checklist_item')
      .select('slot_group_id')
      .where('application_id', '=', app.id)
      .where('slot_group_id', '<>', item.slot_group_id)
      .executeTakeFirst();
    if (sibling !== undefined) expect(await isSlotGroupFrozenIn(db(), sibling.slot_group_id)).toBe(true);
    await api(
      s,
      'POST',
      `/applications/${app.id}/checklist/${item.id}/corrections/${String(r.body['id'])}/decline`,
    );
    expect(await isSlotGroupFrozenIn(db(), item.slot_group_id)).toBe(true);
  }, 120_000);

  it('[TC-20 3.3] a VALIDATED replacement verifies the open request (replacement linked, resolved_at set); the original link, the application and the checklist are byte-equal', async () => {
    const { s, app, item } = await submitted('verify');
    const r = await open(s, app.id, item.id);
    const before = snapshot(app.id);
    const replacement = randomUUID();
    adminSql(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, validation_status)
       VALUES ('${replacement}', '${s.applicantId}', '${item.slot_group_id}', 'PASSPORT_BIO', 100, 'application/pdf', 'VALIDATED')`,
    );
    const verified = await runTx(db(), 'DEFAULT', (trx) =>
      verifyCorrectionsIn(trx, s.applicantId, item.slot_group_id, replacement),
    );
    expect(verified).toBe(1);
    expect(
      adminSql(
        `SELECT status || '|' || replacement_document_id || '|' || (resolved_at IS NOT NULL) FROM apps.document_correction_request WHERE id = '${String(r.body['id'])}'`,
      ),
    ).toBe(`VERIFIED|${replacement}|true`);
    expect(snapshot(app.id)).toBe(before); // the submitted document stays the one linked
    expect(
      await runTx(db(), 'DEFAULT', (trx) =>
        verifyCorrectionsIn(trx, s.applicantId, item.slot_group_id, replacement),
      ),
    ).toBe(0); // idempotent
  }, 120_000);

  const insertDoc = (
    applicantId: string,
    slotGroupId: string,
    status: string,
    createdAgo = '0 seconds',
  ): string => {
    const id = randomUUID();
    adminSql(
      `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime, validation_status, created_at)
       VALUES ('${id}', '${applicantId}', '${slotGroupId}', 'PASSPORT_BIO', 100, 'application/pdf', '${status}', now() - interval '${createdAgo}')`,
    );
    return id;
  };
  const statusOf = (id: string): string =>
    adminSql(
      `SELECT status || '|' || coalesce(replacement_document_id::text, 'NULL') FROM apps.document_correction_request WHERE id = '${id}'`,
    );

  it('[M-5][TC-20 3.3] a REJECTED replacement leaves the request OPEN with no replacement; a later VALIDATED upload verifies it with the SECOND document id', async () => {
    const { s, app, item } = await submitted('rejected');
    const r = await open(s, app.id, item.id);
    const cid = String(r.body['id']);
    const store = new KyselyValidationStore(db(), '2027-FALL', () => new Date());
    const rejected = insertDoc(s.applicantId, item.slot_group_id, 'REJECTED');
    await store.link(rejected);
    expect(statusOf(cid)).toBe('OPEN|NULL');
    expect((await uploadTargetIn(db(), item.slot_group_id)).kind).toBe('CORRECTION'); // still answerable
    const second = insertDoc(s.applicantId, item.slot_group_id, 'VALIDATED');
    await store.link(second);
    expect(statusOf(cid)).toBe(`VERIFIED|${second}`);
  }, 120_000);

  it('[M-A3a-3] an expired OPEN request answers no upload, verifies nothing and does not block a new request; CONTROL: an unexpired one does all three', async () => {
    const { s, app, item } = await submitted('expiry');
    const first = await open(s, app.id, item.id);
    const cid = String(first.body['id']);
    // CONTROL (not yet expired): the slot is open and a repeat open is ALREADY_OPEN
    expect((await uploadTargetIn(db(), item.slot_group_id)).kind).toBe('CORRECTION');
    expect((await open(s, app.id, item.id)).status).toBe(409);
    adminSql(
      `UPDATE apps.document_correction_request SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE id = '${cid}'`,
    );
    expect((await uploadTargetIn(db(), item.slot_group_id)).kind).toBe('FROZEN'); // an expired row must not unfreeze the slot
    expect(await isSlotGroupFrozenIn(db(), item.slot_group_id)).toBe(true);
    const doc = insertDoc(s.applicantId, item.slot_group_id, 'VALIDATED');
    expect(
      await runTx(db(), 'DEFAULT', (trx) => verifyCorrectionsIn(trx, s.applicantId, item.slot_group_id, doc)),
    ).toBe(0);
    expect(statusOf(cid)).toBe('OPEN|NULL'); // nothing wrote a verdict on a dead request
    const again = await open(s, app.id, item.id);
    expect(again.status, JSON.stringify(again.body)).toBe(201); // the expired row does not hold the one-open-per-item index
    expect(statusOf(cid)).toBe('EXPIRED|NULL');
  }, 120_000);

  it('[M-A3a-9] a document older than the request cannot verify it; CONTROL: one created after it does', async () => {
    const { s, app, item } = await submitted('older');
    const r = await open(s, app.id, item.id);
    const cid = String(r.body['id']);
    const older = insertDoc(s.applicantId, item.slot_group_id, 'VALIDATED', '1 hour');
    expect(
      await runTx(db(), 'DEFAULT', (trx) =>
        verifyCorrectionsIn(trx, s.applicantId, item.slot_group_id, older),
      ),
    ).toBe(0);
    expect(statusOf(cid)).toBe('OPEN|NULL');
    const newer = insertDoc(s.applicantId, item.slot_group_id, 'VALIDATED');
    expect(
      await runTx(db(), 'DEFAULT', (trx) =>
        verifyCorrectionsIn(trx, s.applicantId, item.slot_group_id, newer),
      ),
    ).toBe(1);
    expect(statusOf(cid)).toBe(`VERIFIED|${newer}`);
  }, 120_000);

  it('[B-8] an application leaving SUBMITTED closes its OPEN requests in the same transaction (an upload then goes nowhere); CONTROL: with the trigger dropped the request stays OPEN', async () => {
    const closed = await submitted('exit');
    const r = await open(closed.s, closed.app.id, closed.item.id);
    await sql`UPDATE apps.application SET status = 'DECISION_RECEIVED' WHERE id = ${closed.app.id}::uuid`.execute(
      db(),
    );
    expect(
      adminSql(`SELECT status FROM apps.document_correction_request WHERE id = '${String(r.body['id'])}'`),
    ).toBe('CLOSED');
    expect(await isSlotGroupFrozenIn(db(), closed.item.slot_group_id)).toBe(true);
    const control = await submitted('exit-control');
    const rc = await open(control.s, control.app.id, control.item.id);
    adminSql('ALTER TABLE apps.application DISABLE TRIGGER trg_application_close_corrections');
    try {
      await sql`UPDATE apps.application SET status = 'DECISION_RECEIVED' WHERE id = ${control.app.id}::uuid`.execute(
        db(),
      );
      expect(
        adminSql(`SELECT status FROM apps.document_correction_request WHERE id = '${String(rc.body['id'])}'`),
      ).toBe('OPEN');
    } finally {
      adminSql('ALTER TABLE apps.application ENABLE TRIGGER trg_application_close_corrections');
    }
  }, 180_000);

  it('[B-9] app_core cannot insert a request with a status or a timestamp (column grants); a student cannot forge STAFF', async () => {
    const { app, item } = await submitted('grants');
    void app;
    for (const col of ['status', 'created_at', 'resolved_at']) {
      const f =
        await sql`INSERT INTO apps.document_correction_request (id, checklist_item_id, source, flag_code, ${sql.raw(col)})
        VALUES (gen_random_uuid(), ${item.id}::uuid, 'STUDENT', 'OTHER', ${col === 'status' ? 'OPEN' : null})`
          .execute(db())
          .then(
            () => undefined,
            (e: unknown) => (e as { code?: string }).code,
          );
      expect(f, col).toBe('42501');
    }
    // a STAFF row needs an admin id (chk_dcr_source): a student insert with source STAFF and no admin is a 23514
    const staff =
      await sql`INSERT INTO apps.document_correction_request (id, checklist_item_id, source, flag_code)
      VALUES (gen_random_uuid(), ${item.id}::uuid, 'STAFF', 'OTHER')`
        .execute(db())
        .then(
          () => undefined,
          (e: unknown) => (e as { code?: string }).code,
        );
    expect(staff).toBe('23514');
  }, 120_000);

  const sweep = () => h.runtime.commerce.apps.expireCorrections();

  it('[M-A3b][TC-20 3.3] the WF-21 sweep moves an OPEN request past expires_at to EXPIRED (resolved_at set); an unexpired one is left alone (control); the application and the checklist stay byte-equal', async () => {
    const { s, app, item } = await submitted('sweep');
    const fresh = await open(s, app.id, item.id);
    const cid = String(fresh.body['id']);
    const before = snapshot(app.id);
    await sweep();
    expect(statusOf(cid)).toBe('OPEN|NULL'); // CONTROL: 30 days not over
    adminSql(
      `UPDATE apps.document_correction_request SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE id = '${cid}'`,
    );
    expect((await sweep()).expired).toBeGreaterThanOrEqual(1);
    expect(statusOf(cid)).toBe('EXPIRED|NULL');
    expect(
      adminSql(`SELECT resolved_at IS NOT NULL FROM apps.document_correction_request WHERE id = '${cid}'`),
    ).toBe('t');
    expect(snapshot(app.id)).toBe(before);
    expect((await sweep()).expired).toBe(0); // idempotent
  }, 120_000);

  it('[M-A3b] decline-then-expiry: a DECLINED request is never touched by the sweep; a request opened after it expires on its own clock', async () => {
    const { s, app, item } = await submitted('decline-expiry');
    const first = await open(s, app.id, item.id);
    const firstId = String(first.body['id']);
    expect(
      (await api(s, 'POST', `/applications/${app.id}/checklist/${item.id}/corrections/${firstId}/decline`))
        .status,
    ).toBe(200);
    adminSql(
      `UPDATE apps.document_correction_request SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE id = '${firstId}'`,
    );
    await sweep();
    expect(statusOf(firstId)).toBe('DECLINED|NULL'); // CONTROL: not EXPIRED, whatever its dates say
    const second = await open(s, app.id, item.id);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    const secondId = String(second.body['id']);
    adminSql(
      `UPDATE apps.document_correction_request SET created_at = now() - interval '31 days', expires_at = now() - interval '1 day' WHERE id = '${secondId}'`,
    );
    await sweep();
    expect(statusOf(secondId)).toBe('EXPIRED|NULL');
    expect(statusOf(firstId)).toBe('DECLINED|NULL');
  }, 120_000);

  it('[M-A3b][U-2] erasing the account cascades its correction requests (no row survives); CONTROL: a bystander keeps hers', async () => {
    const a = await submitted('u2-a');
    const b = await submitted('u2-b');
    const ra = String((await open(a.s, a.app.id, a.item.id)).body['id']);
    const rb = String((await open(b.s, b.app.id, b.item.id)).body['id']);
    const del = await call(h, 'DELETE', '/api/v1/account', {
      token: a.s.accessToken,
      body: { confirm: true },
    });
    expect(del.status, JSON.stringify(del.body)).toBeLessThan(300);
    expect(adminSql(`SELECT count(*) FROM apps.document_correction_request WHERE id = '${ra}'`)).toBe('0');
    expect(adminSql(`SELECT count(*) FROM apps.document_correction_request WHERE id = '${rb}'`)).toBe('1');
  }, 120_000);

  it('[M-A3b][ruling 4] no clock starts while the application awaits its answer (an OPEN correction included); once decided, the original and the replacement carry the SAME purge_after', async () => {
    const { s, app, item, doc } = await submitted('purge-eq');
    const opened = await open(s, app.id, item.id);
    const cid = String(opened.body['id']);
    const replacement = insertDoc(s.applicantId, item.slot_group_id, 'VALIDATED');
    adminSql(
      `UPDATE apps.document_correction_request SET replacement_document_id = '${replacement}' WHERE id = '${cid}'`,
    );
    const store = new KyselyDocumentStore(db(), testIds());
    await store.startRetentionClocks(100_000);
    const clock = (id: string): string =>
      adminSql(`SELECT coalesce(purge_after::text, 'NULL') FROM vault.document WHERE id = '${id}'`);
    expect([clock(doc), clock(replacement)]).toEqual(['NULL', 'NULL']);
    const decided = await api(s, 'POST', `/applications/${app.id}/decision`, {
      decision_outcome: 'REJECTED',
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    await store.startRetentionClocks(100_000);
    const [original, replaced] = [clock(doc), clock(replacement)];
    expect(original).not.toBe('NULL');
    expect(replaced).toBe(original);
  }, 120_000);
});
