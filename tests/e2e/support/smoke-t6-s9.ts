import { randomUUID } from 'node:crypto';
import { ADMIN_ROLES } from '@prometheus/contracts';
import { type CoreProcess, adminQuery, check, expectStatus, step } from './smoke-kit.js';
import { enrollAdmins, loginAdmins, stepUpAs, type SmokeAdmin } from './smoke-admins.js';
import { OpsApiProcess, opsApi, startStepUpCore } from './smoke-ops.js';
import type { AdminRole } from '@prometheus/contracts';

const BASE = '/api/v1/admin';

/**
 * s9 (M-C3, G9 "withheld doc + WebAuthn Ops override" and "Looking Glass + Observatory RBAC/403"): the ops-api and the core (it confirms every step-up) as two processes over the real
 * database and five real enrolled passkeys. (1) The student 360 is masked for Student Support and unmasked only for the holder of a 300 s break-glass grant. (2) A document the pipeline parked is
 * approved by Student Support with a WebAuthn step-up, which moves its checklist item and application; a tampered signature does not. (3) The Looking Glass and the
 * Observatory answer each role at ITS disclosure over the same cells (k >= 5 below SUPER_ADMIN / OPS_MANAGER, the raw stream 403 for the other three), a FULL read is audited, and
 * the raw export is 403 for all five. (4) The six breakers of WF-15 are readable. The parked document and the feedback cells are SEEDED rows (the pipeline that parks a document is
 * smoke:t5's, the WF-15 evaluator is `t6-mc3-wf15.it`): this stage proves the routes, the roles and the passkeys, not those producers.
 */
export async function stageS9(): Promise<void> {
  const enrolled = enrollAdmins('s9');
  const admins = enrolled.admins;
  const as = (role: AdminRole): SmokeAdmin => {
    const a = admins.get(role);
    if (a === undefined) throw new Error(role);
    return a;
  };
  const ops = await OpsApiProcess.start();
  let core: CoreProcess | undefined;
  const tag = randomUUID().slice(0, 8);
  const sql = (statement: string): string => adminQuery(statement);
  const get = (role: AdminRole, path: string) => opsApi('GET', `${BASE}${path}`, { token: as(role).token });
  const created: string[] = [];
  const cleanup: string[] = [];
  try {
    await step(
      's9.0 the core starts, the ops-api starts with the recipient HMAC key of the staff push, and all five roles log in',
      async () => {
        core = await startStepUpCore();
        await ops.waitHealthy(30_000);
        await loginAdmins(admins);
      },
    );

    // ---- the student the steps work on -------------------------------------------------------------------------------------------------------------------
    const student = randomUUID();
    const slot = randomUUID();
    const doc = randomUUID();
    const order = randomUUID();
    const item = randomUUID();
    const application = randomUUID();
    const checklist = randomUUID();
    await step('s9.1 seed a student with a parked (NEEDS_HUMAN_GLANCE) document and its application', () => {
      sql(
        `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac, full_name_latin)
         VALUES ('${student}', 'smoke.s9.${tag}@example.test', '${student.replaceAll('-', '')}${'e'.repeat(32)}', '${student.replaceAll('-', '')}${'f'.repeat(32)}', 'Elvin Mammadov')`,
      );
      sql(
        `SET session_replication_role = replica;
         INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES ('${slot}', '${student}', 'TRANSCRIPT_OF_RECORDS');
         INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, purge_after)
           VALUES ('${doc}', '${student}', '${slot}', 'TRANSCRIPT', NULL, 100, 'application/pdf', '${'a'.repeat(64)}', 'NEEDS_HUMAN_GLANCE', 'doc/${doc}/c',
                   '{"reason_codes":["PREVIEW_WITHHELD_FRAMING"],"pages":2}'::jsonb, date_trunc('second', now() + interval '700 days'));
         INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, provider_payment_intent_id, price_set_id)
           VALUES ('${order}', 'PRM-2026-' || upper(substr(md5('${order}'), 1, 10)), '${student}', 'S2026', 'OPTION_C_VAT_INCLUSIVE', '{}'::jsonb, repeat('a', 64), 'PAID', 'AZ', 'POST_STS_INCLUSIVE', 10000, 10000, 10000, now() + interval '1 hour', 'pi_smoke_s9_${tag}', (SELECT id FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE')));
         INSERT INTO commerce.order_item (id, order_id, program_id, program_season_spec_id, admission_season, pricing_tier_code, unit_price_eur_cents, effective_cash_eur_cents, entitled_value_eur_cents, source_payment_legs_json)
           VALUES ('${item}', '${order}', 'smoke-s9', '${randomUUID()}', 'S2026', 'T1', 10000, 10000, 10000, '[]'::jsonb);
         INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, priced_profile_version, priced_at)
           VALUES ('${application}', '${student}', '${order}', '${item}', 'smoke-s9', '${randomUUID()}', 'S2026', 'COLLECTING_DOCS', 1, now());
         INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory, status, phase)
           VALUES ('${checklist}', '${application}', '${slot}', 'TRANSCRIPT_OF_RECORDS', true, 'MISSING', 'SUBMISSION')`,
      );
      created.push(student);
    });

    await step(
      "s9.2 the 360 is masked for Student Support, and only SUPER_ADMIN's 300 s break-glass grant unmasks it (the grant is a step-up bound to the applicant)",
      async () => {
        const masked = expectStatus(
          await get('STUDENT_SUPPORT', `/applicants/${student}/360`),
          200,
          '360 SS',
        );
        check(
          !JSON.stringify(masked.body).includes('Elvin Mammadov'),
          'the masked 360 does not hold the full name',
        );
        check(!JSON.stringify(masked.body).includes(`smoke.s9.${tag}@example.test`), 'nor the e-mail');
        const reveal = await stepUpAs(
          as('SUPER_ADMIN'),
          'POST',
          `${BASE}/applicants/${student}/pii-reveal`,
          'BREAK_GLASS_APPLICANT_PII',
          {
            applicant_id: student,
            reason: 'smoke s9: confirming the student before a call, checked against the ticket',
          },
        );
        check(reveal.status === 201, 'the break-glass grant is opened (201)', reveal);
        const open = expectStatus(await get('SUPER_ADMIN', `/applicants/${student}/360`), 200, '360 S');
        check(
          JSON.stringify(open.body).includes('Elvin Mammadov'),
          'the holder of the live grant reads the unmasked name',
        );
        const still = expectStatus(
          await get('STUDENT_SUPPORT', `/applicants/${student}/360`),
          200,
          '360 SS again',
        );
        check(
          !JSON.stringify(still.body).includes('Elvin Mammadov'),
          "the grant is S's own: Student Support stays masked",
        );
      },
    );

    await step(
      's9.3 withheld document: a tampered WebAuthn signature is refused, then Student Support approves it: VALIDATED, its checklist item VALIDATED, one zero-PII audit row',
      async () => {
        const payload = {
          document_id: doc,
          decision: 'APPROVE',
          reason: 'smoke s9: the glance shows a clean transcript, the model withheld it on framing alone',
        };
        const options = await opsApi('POST', `${BASE}/step-up/options`, {
          token: as('STUDENT_SUPPORT').token,
          body: { action_type: 'DOC_OVERRIDE', payload },
        });
        expectStatus(options, 200, 'options');
        const tampered = await stepUpAs(
          as('STUDENT_SUPPORT'),
          'POST',
          `${BASE}/documents/${randomUUID()}/override`,
          'DOC_OVERRIDE',
          payload,
        );
        check(
          [400, 403, 404].includes(tampered.status),
          'a signature for one document cannot decide another',
          tampered,
        );
        check(
          sql(`SELECT validation_status FROM vault.document WHERE id = '${doc}'`) === 'NEEDS_HUMAN_GLANCE',
          'the document is unchanged',
        );
        const res = await stepUpAs(
          as('STUDENT_SUPPORT'),
          'POST',
          `${BASE}/documents/${doc}/override`,
          'DOC_OVERRIDE',
          payload,
        );
        check(res.status === 200, 'the override is accepted', res);
        check(
          sql(`SELECT validation_status FROM vault.document WHERE id = '${doc}'`) === 'VALIDATED',
          'the document is VALIDATED',
        );
        check(
          sql(`SELECT status FROM apps.checklist_item WHERE id = '${checklist}'`) === 'VALIDATED',
          'its checklist item is VALIDATED',
        );
        const audit = sql(
          `SELECT coalesce(string_agg(coalesce(before_json::text, '') || coalesce(after_json::text, '') || reason, '|'), '') FROM ops.admin_audit_log WHERE target_id = '${doc}'`,
        );
        check(
          audit !== '' && !audit.includes('Elvin') && !audit.includes(tag),
          'the audit row exists and names no student',
        );
      },
    );

    // ---- Looking Glass and Observatory -------------------------------------------------------------------------------------------------------------------
    const surfaceBig = `smoke.s9.${tag}.big`;
    const surfaceSmall = `smoke.s9.${tag}.small`;
    const stepBig = `smokes9_${tag}_big`;
    const stepSmall = `smokes9_${tag}_small`;
    await step(
      's9.4 seed one cell with 6 respondents and one with 3 (feedback and funnel), refresh the funnel view',
      () => {
        const applicants = Array.from({ length: 9 }, () => randomUUID());
        for (const id of applicants)
          sql(
            `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac) VALUES ('${id}', 'smoke.s9.${id.slice(0, 8)}@example.test', '${id.replaceAll('-', '')}${'e'.repeat(32)}', '${id.replaceAll('-', '')}${'f'.repeat(32)}')`,
          );
        created.push(...applicants);
        applicants.forEach((id, i) =>
          sql(
            `INSERT INTO fb.ai_feedback_event (id, applicant_id, respondent_role, subject_type, target_id, surface_code, sentiment)
           VALUES ('${randomUUID()}', '${id}', 'APPLICANT', 'BLUEPRINT', '${randomUUID()}', '${i < 6 ? surfaceBig : surfaceSmall}', 'UP')`,
          ),
        );
        const rows = (name: string, n: number): string =>
          Array.from(
            { length: n },
            () => `(gen_random_uuid(), now(), gen_random_uuid(), '${name}', 'SERVER_AUTHORITATIVE')`,
          ).join(',');
        sql(
          `INSERT INTO tel.user_behavior_event (event_id, occurred_at, session_id, event_name, authority) VALUES ${rows(stepBig, 6)}, ${rows(stepSmall, 3)}; REFRESH MATERIALIZED VIEW tel.mv_funnel_step_daily`,
        );
        cleanup.push(
          `DELETE FROM fb.ai_feedback_event WHERE surface_code LIKE 'smoke.s9.${tag}.%'`,
          `DELETE FROM tel.user_behavior_event WHERE event_name LIKE 'smokes9_${tag}_%'; REFRESH MATERIALIZED VIEW tel.mv_funnel_step_daily`,
        );
      },
    );

    await step(
      's9.5 Looking Glass: S and O read FULL (the 3-respondent cell shows), Student Support and Finance read K5 (it is suppressed, no measure), the raw stream is S and O only',
      async () => {
        const cell = (body: Record<string, unknown>, surface: string): Record<string, unknown> | undefined =>
          (body['cells'] as Array<Record<string, unknown>>).find((c) => c['surface_code'] === surface);
        for (const role of ['SUPER_ADMIN', 'OPS_MANAGER'] as const) {
          const res = expectStatus(await get(role, '/looking-glass/overview'), 200, `overview ${role}`);
          check(res.body['disclosure'] === 'FULL', `${role} reads FULL`);
          check(cell(res.body, surfaceSmall)?.['respondents'] === 3, `${role} sees the 3-respondent cell`);
        }
        for (const role of ['STUDENT_SUPPORT', 'FINANCE_ANALYST', 'WIKI_EDITOR'] as const) {
          const res = expectStatus(await get(role, '/looking-glass/overview'), 200, `overview ${role}`);
          const small = cell(res.body, surfaceSmall);
          check(res.body['k_min'] === 5, `${role} reads k >= 5`, res.body['disclosure']);
          check(
            small?.['suppressed'] === true && small['respondents'] === null,
            `${role}: the 3-respondent cell is suppressed with no measure`,
            small,
          );
          check(cell(res.body, surfaceBig)?.['respondents'] === 6, `${role}: the 6-respondent cell shows`);
        }
        expectStatus(await get('OPS_MANAGER', '/looking-glass/stream'), 200, 'stream O');
        for (const role of ['STUDENT_SUPPORT', 'WIKI_EDITOR', 'FINANCE_ANALYST'] as const)
          expectStatus(await get(role, '/looking-glass/stream'), 403, `stream ${role}`);
        check(
          Number(
            sql(
              `SELECT count(*) FROM ops.admin_audit_log WHERE action IN ('LOOKING_GLASS_OVERVIEW_READ', 'LOOKING_GLASS_STREAM_READ') AND created_at > now() - interval '10 minutes'`,
            ),
          ) >= 3,
          'the FULL reads are audited',
        );
      },
    );

    await step(
      's9.6 Observatory: the funnel at each role disclosure (3-actor step suppressed below FULL), the Wiki editor 403, the raw export 403 for ALL FIVE roles',
      async () => {
        const stepCell = (body: Record<string, unknown>, key: string): Record<string, unknown> | undefined =>
          (body['cells'] as Array<Record<string, unknown>>).find((c) => c['step_key'] === key);
        const full = expectStatus(await get('SUPER_ADMIN', '/observatory/overview'), 200, 'obs S');
        check(stepCell(full.body, stepSmall)?.['distinct_actors'] === 3, 'FULL: the 3-actor step shows');
        for (const role of ['STUDENT_SUPPORT', 'FINANCE_ANALYST'] as const) {
          const res = expectStatus(await get(role, '/observatory/overview'), 200, `obs ${role}`);
          const small = stepCell(res.body, stepSmall);
          check(
            small?.['suppressed'] === true && small['distinct_actors'] === null,
            `${role}: the 3-actor step is suppressed`,
            small,
          );
          check(stepCell(res.body, stepBig)?.['distinct_actors'] === 6, `${role}: the 6-actor step shows`);
        }
        expectStatus(await get('WIKI_EDITOR', '/observatory/overview'), 403, 'obs W');
        for (const role of ADMIN_ROLES) {
          const res = await get(role, '/observatory/export-raw');
          check(
            res.status === 403 && res.body['code'] === 'RAW_EXPORT_FORBIDDEN',
            `${role}: export-raw is 403 RAW_EXPORT_FORBIDDEN`,
            res,
          );
        }
      },
    );

    await step('s9.7 WF-15: the six breakers CB-01..CB-06 are readable with their state', async () => {
      const res = expectStatus(await get('SUPER_ADMIN', '/breakers'), 200, 'breakers');
      const ids = (res.body['breakers'] as Array<{ breaker_id: string }>).map((b) => b.breaker_id);
      for (const id of ['CB-01', 'CB-02', 'CB-03', 'CB-04', 'CB-05', 'CB-06'])
        check(ids.includes(id), `${id} is listed`, ids);
    });
  } finally {
    try {
      for (const statement of cleanup) sql(statement);
      for (const id of created)
        sql(
          `SET session_replication_role = replica; DELETE FROM apps.checklist_item WHERE application_id IN (SELECT id FROM apps.application WHERE applicant_id = '${id}'); DELETE FROM apps.application WHERE applicant_id = '${id}'; DELETE FROM commerce.order_item WHERE order_id IN (SELECT id FROM commerce."order" WHERE applicant_id = '${id}'); DELETE FROM commerce."order" WHERE applicant_id = '${id}'; DELETE FROM vault.document WHERE applicant_id = '${id}'; DELETE FROM apps.slot_group WHERE applicant_id = '${id}'; DELETE FROM ops.break_glass_grant WHERE applicant_id = '${id}'; DELETE FROM identity.applicant WHERE id = '${id}'`,
        );
    } catch (error) {
      console.log(`[smoke:t6] s9 cleanup: ${error instanceof Error ? error.message : String(error)}`);
    }
    ops.stop();
    core?.stop();
    enrolled.cleanup();
  }
}
