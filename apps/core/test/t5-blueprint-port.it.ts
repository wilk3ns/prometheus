import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T5-G3][TECH_CONSULT-9 M4] `BlueprintResolutionPort`: T-PAID (CART) freezes the PII-free `matched_profile_snapshot_json`
 * (incl. `profile_version`) on every application it creates and hands the application ids to the port AFTER the commit;
 * a port failure never undoes a payment. The harness hands the commit a test-local recording double; the production composition runs the DBOS WF-02 starter (t5-wf02.it.ts).
 */
describe('[T5-G3][M4] Blueprint resolution port and the frozen profile snapshot', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
  });
  afterAll(async () => {
    await h?.close();
  });
  const db = () => h.runtime.db;
  const port = () => {
    if (h.blueprintRecorder === undefined) throw new Error('this IT runs on the recording WF-02 double');
    return h.blueprintRecorder;
  };

  it('every application of a paid CART carries the snapshot (profile_version, derived is_minor, NO dob / name / contact) and is handed to the port once', async () => {
    const s = await c.buyer('bp-snapshot');
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    expect(await c.payStatus(placed.intentId)).toBe('PAID');
    const apps = await db()
      .selectFrom('apps.application')
      .select(['id', 'matched_profile_snapshot_json'])
      .where('applicant_id', '=', s.applicantId)
      .execute();
    expect(apps).toHaveLength(2);
    const version = (
      await db()
        .selectFrom('intake.academic_profile')
        .select('profile_version')
        .where('applicant_id', '=', s.applicantId)
        .executeTakeFirstOrThrow()
    ).profile_version;
    for (const a of apps) {
      const snap = a.matched_profile_snapshot_json as Record<string, unknown>;
      expect(snap['profile_version']).toBe(version);
      expect(typeof snap['is_minor']).toBe('boolean');
      expect(Object.keys(snap).sort()).toEqual(
        [
          'citizenship_country',
          'diploma_country',
          'diploma_status',
          'diploma_type',
          'exams',
          'expected_diploma_month', // TC-13 L-4: the month an IN_PROGRESS diploma is expected (no PII)
          'gpa_normalized_100',
          'is_minor',
          'math_grade_100',
          'prior_field_code',
          'prior_instruction_language',
          'profile_version',
          'residence_country',
          'target_degree',
          'years_of_schooling',
        ].sort(),
      );
      expect(JSON.stringify(snap)).not.toMatch(/dob|birth|full_name|email|phone|name/i);
      expect(port().requests.filter((id) => id === a.id)).toHaveLength(1);
    }
    // frozen: a later profile edit (new version) never reaches the stored snapshot, while the live profile DID change
    await sql`UPDATE intake.academic_profile SET profile_version = profile_version + 1, gpa_normalized_100 = 12 WHERE applicant_id = ${s.applicantId}::uuid`.execute(
      db(),
    );
    const live = await db()
      .selectFrom('intake.academic_profile')
      .select(['profile_version', 'gpa_normalized_100'])
      .where('applicant_id', '=', s.applicantId)
      .executeTakeFirstOrThrow();
    expect(live.profile_version).toBe(version + 1);
    expect(Number(live.gpa_normalized_100)).toBe(12);
    for (const a of apps) {
      const again = await db()
        .selectFrom('apps.application')
        .select('matched_profile_snapshot_json')
        .where('id', '=', a.id)
        .executeTakeFirstOrThrow();
      const snap = again.matched_profile_snapshot_json as Record<string, unknown>;
      expect(snap['profile_version']).toBe(version); // still the version the order was paid at
      expect(Number(snap['gpa_normalized_100'])).not.toBe(12);
      expect(again.matched_profile_snapshot_json).toEqual(a.matched_profile_snapshot_json);
    }
  });

  it('a port that fails to start never undoes the payment: the order stays PAID and a P1 is raised', async () => {
    const s = await c.buyer('bp-fail');
    const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
    const start = vi.spyOn(port(), 'start').mockRejectedValue(new Error('workflow engine down'));
    const events = captureEvents();
    try {
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
    } finally {
      events.restore();
      start.mockRestore();
    }
    expect(events.named('BLUEPRINT_START_FAILED')).toHaveLength(2);
    expect(
      (
        await db()
          .selectFrom('apps.application')
          .select('status')
          .where('applicant_id', '=', s.applicantId)
          .execute()
      ).map((a) => a.status),
    ).toEqual(['PAID_RESOLVING_REQ', 'PAID_RESOLVING_REQ']);
  });

  it('the port is told AFTER the commit: a payment that rolls back (stale / refused) starts nothing', async () => {
    const before = port().requests.length;
    const s = await c.buyer('bp-refused');
    const q = await c.quoteOk(s, [cat.t2, cat.t3]);
    // EU card on an EU checkout IP: rule 8 fails the order (refund); no application, no port call
    const o = await c.order(s, q['quote_id'], {}, { 'x-test-ip-country': 'DE' });
    expect(o.status).toBe(201);
    const row = await c.orderRow(String(o.body['order_id']));
    await c.pay(row.provider_payment_intent_id ?? '', { cardCountry: 'DE' });
    expect((await c.orderRow(row.id)).status).toBe('FAILED');
    expect(port().requests.length).toBe(before);
  });
});
