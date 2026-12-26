import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, itConnection, withSuperuserSessions } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { KyselyStage6Store, PORTAL_CHECK_MS } from '../src/modules/apps/infra/kysely-stage6-store.js';
import { FieldDigester } from '../src/modules/compliance/index.js';
import { openRouteHarness, type RouteHarness } from './support/admin-route-it.js';
import { seedCatalog } from './support/commerce-it.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { M3Fixtures } from './support/m3-fixtures.js';
import { as, functionBefore } from './support/session-as.js';

/**
 * [ENG-T8][ARCHITECT-0045-RULING-ADDENDUM items 6 and 7][migration 0045] What the ops-api's login may add to the WORM evidence of a submission, and how far ahead it may arm the check-in. The honest writer is
 * the real route as `ops_api_server`; a forged statement runs in the transaction of a submission that login made, which is the one place the guard lets a row in at all.
 */
const V = '2026122400045';
const WRITTEN = `RETURNING 'WRITTEN' AS v`;
let h: RouteHarness;
let core: Database;
let clock: string;
const fx = new M3Fixtures();

beforeAll(async () => {
  clock = fileClock();
  h = await openRouteHarness();
  core = await connectAs('app_core', itConnection('app_core'));
});
afterAll(async () => {
  retireStateSince(clock);
  await core?.destroy();
  await h?.close();
});

/** A student who started the hand-over, every document validated. */
const ready = () => {
  const s = fx.student();
  const app = fx.application(s.id, { status: 'READY_TO_SUBMIT', swapLocked: true });
  fx.checklistItem(app.id, fx.slotGroup(s.id, 'TRANSCRIPT_OF_RECORDS'), { status: 'VALIDATED' });
  return app;
};
const markSubmitted = async (applicationId: string): Promise<void> => {
  const res = await h.post('OPS_MANAGER', `/api/v1/admin/applications/${applicationId}/mark-submitted`, {
    note_code: 'STUDENT_CONFIRMED_ON_PORTAL',
    external_application_ref: 'PORTAL-45',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

describe('[ENG-T8][0045-13] trg_attestation_ops_guard: one row for each submission, and nothing in it but the evidence', () => {
  it('test 13: beside the row of the submission, a second one, a redaction and a key the writer does not know are refused; CONTROLS: the guard of before 0045 takes each, and the real route commits its one row', async () => {
    const app = ready();
    const evidence = {
      application_id: app.id,
      confirmation_copy_key: null,
      confirmation_text_sha256: null,
      external_application_ref_digest: 'it',
      snapshot_digest: 'it',
    };
    const attest = (over: Readonly<Record<string, string>> = {}, item: object = evidence): string => {
      const row = {
        id: 'gen_random_uuid()',
        order_id: `'${app.orderId}'`,
        kind: `'STAGE6_SUBMITTED'`,
        items_json: `'[${JSON.stringify(item)}]'`,
        locale: `'en'`,
        signed_at_utc: 'now()',
        field_digests_json: `'{}'`,
        ...over,
      };
      return `INSERT INTO compliance.checkout_attestation_log (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')}) ${WRITTEN}`;
    };
    const submitted = `SET LOCAL SESSION AUTHORIZATION ops_api_server;
      UPDATE apps.application SET status = 'SUBMITTED', submitted_at = now(), external_application_ref = 'PORTAL-45', updated_at = now() WHERE id = '${app.id}'`;
    const beside = (...first: readonly string[]): string =>
      [submitted, ...first, 'RESET SESSION AUTHORIZATION'].join('; ');
    const { snapshot_digest: _digest, ...short } = evidence;
    const forged: Readonly<Record<string, readonly [string, string]>> = {
      'a second row': [beside(attest()), attest()],
      'redacted at birth': [beside(), attest({ redacted_at: 'now()' })],
      'a redaction reason': [beside(), attest({ redaction_reason: `'it'` })],
      'a key more': [beside(), attest({}, { ...evidence, note: 'anything' })],
      'a key less': [beside(), attest({}, short)],
      'the one-key row the guard of 0044 took': [beside(), attest({}, { application_id: app.id })],
    };
    const before = functionBefore(V, 'compliance.guard_attestation_ops_insert');
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', attest(), { setup: beside() })).toBe('WRITTEN');
      for (const [what, [setup, statement]] of Object.entries(forged)) {
        expect(await as(s, 'ops_api_server', statement, { setup }), what).toBe(
          '42501 ATTESTATION_ROW_FORBIDDEN',
        );
        expect(await as(s, 'ops_api_server', statement, { setup: `${before}; ${setup}` }), what).toBe(
          'WRITTEN',
        );
      }
    });

    await markSubmitted(app.id);
    expect(
      adminSql(
        `SELECT count(*) || ' ' || string_agg((SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(items_json -> 0) k), ';')
           FROM compliance.checkout_attestation_log WHERE order_id = '${app.orderId}' AND kind = 'STAGE6_SUBMITTED'`,
      ),
    ).toBe(`1 ${Object.keys(evidence).sort().join(',')}`);
  });
});

describe('[ENG-T8][0045-15] trg_application_ops_guard: the next check-in', () => {
  it('test 15: the login arms a check-in at most 8 days ahead: neither infinity nor 9 days; CONTROLS: the guard of before 0045 takes both; the real submission and the re-arm arm theirs', async () => {
    const app = ready();
    // a portal that sends no mail of its own: the submission arms the check-in. The programme is one the catalogue has: the route updates the row twice, so its keys are checked
    const { t1 } = await seedCatalog(randomUUID().slice(0, 6));
    adminSql(
      `SET LOCAL session_replication_role = replica; UPDATE apps.application SET sends_email_notifications = false, portal_reminders_enabled = true, program_id = '${t1.program_id}', program_season_spec_id = (SELECT id FROM wiki.program_season_spec WHERE program_id = '${t1.program_id}') WHERE id = '${app.id}'`,
    );
    await markSubmitted(app.id);
    const next = (): string =>
      adminSql(`SELECT next_portal_reminder_at > now() FROM apps.application WHERE id = '${app.id}'`);
    expect(next()).toBe('t');

    const arm = (at: string): string =>
      `UPDATE apps.application SET next_portal_reminder_at = ${at} WHERE id = '${app.id}' ${WRITTEN}`;
    const before = functionBefore(V, 'apps.guard_application_ops');
    await withSuperuserSessions(1, async ([s]) => {
      if (s === undefined) throw new Error('no session');
      expect(await as(s, 'ops_api_server', arm(`now() + interval '${PORTAL_CHECK_MS} milliseconds'`))).toBe(
        'WRITTEN',
      );
      for (const at of [`'infinity'`, `now() + interval '9 days'`]) {
        expect(await as(s, 'ops_api_server', arm(at)), at).toBe('42501 APPLICATION_TRANSITION_FORBIDDEN');
        expect(await as(s, 'ops_api_server', arm(at), { setup: before }), at).toBe('WRITTEN');
      }
    });

    const digester = new FieldDigester('it-attestation-pepper-'.repeat(2));
    // the timer handler of the core re-arms; the ops-api has no such call, and 0041 refuses it the timer
    const store = new KyselyStage6Store(core, createUuidV7Generator(systemClock), () => new Date(), digester);
    expect(await store.rearmPortalCheck(app.id, 2, new Date())).toBe(true);
    expect(next()).toBe('t');
  });
});
