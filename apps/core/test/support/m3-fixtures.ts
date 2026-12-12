import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { Fixtures, hex64 } from './money-fixtures.js';

/**
 * Database fixtures of the M3 route ITs (T6 M-C3 P4), written as the superuser the IT already holds (`adminSql`) with the foreign keys of the application tables
 * relaxed for the fixture row only (`session_replication_role = replica` is per call: the route under test runs with every trigger and key in force). A student with a
 * named identity (so a test can look for the name in an audit row and a response), a slot group, a document, an application with checklist items, a thread.
 */
export const M3_NAME = 'Elvin Mammadov';
export const M3_EMAIL_LOCAL = 'elvin.mammadov';

export class M3Fixtures extends Fixtures {
  /** A student with a name, an e-mail and a phone: every field the 360 view masks. */
  student(): { id: string; email: string } {
    const id = this.applicant();
    const email = `${M3_EMAIL_LOCAL}.${id.slice(0, 8)}@example.test`;
    adminSql(
      `UPDATE identity.applicant SET full_name_latin = '${M3_NAME}', personal_email = '${email}', phone_e164 = '+994501234567', dob = '2006-05-17',
          citizenship_country = 'AZ', residence_country = 'AZ' WHERE id = '${id}'`,
    );
    return { id, email };
  }

  slotGroup(applicantId: string, requirementCode: string): string {
    const id = randomUUID();
    adminSql(
      `INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES ('${id}', '${applicantId}', '${requirementCode}')`,
    );
    return id;
  }

  document(
    applicantId: string,
    slotGroupId: string,
    over: { status?: string; clean?: boolean; type?: string } = {},
  ): string {
    const id = randomUUID();
    const clean = over.clean ?? true;
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, quarantine_blob, size_bytes, mime, sha256, validation_status, clean_blob, report_json, purge_after)
         VALUES ('${id}', '${applicantId}', '${slotGroupId}', '${over.type ?? 'TRANSCRIPT'}', NULL, 100, 'application/pdf', '${hex64()}', '${over.status ?? 'NEEDS_HUMAN_GLANCE'}',
                 ${clean ? `'doc/${id}/c'` : 'NULL'}, '{"reason_codes":["PREVIEW_WITHHELD_FRAMING"],"pages":2}'::jsonb, date_trunc('second', now() + interval '700 days'))`,
    );
    return id;
  }

  /** An application of `applicantId` with a real order and item (so the commerce lineage and the WORM attestation have something to stand on). */
  application(
    applicantId: string,
    over: { status?: string; swapLocked?: boolean; legsJson?: string } = {},
  ): { id: string; orderId: string; itemId: string } {
    const id = randomUUID();
    const orderId = this.order({ applicantId });
    const itemId = randomUUID();
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO commerce.order_item (id, order_id, program_id, program_season_spec_id, admission_season, pricing_tier_code, unit_price_eur_cents, effective_cash_eur_cents,
           entitled_value_eur_cents, source_payment_legs_json)
         VALUES ('${itemId}', '${orderId}', 'it-program', '${randomUUID()}', 'S2026', 'T1', 10000, 10000, 10000, '${over.legsJson ?? '[]'}'::jsonb);
       INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, status, swap_locked_at, priced_profile_version, priced_at)
         VALUES ('${id}', '${applicantId}', '${orderId}', '${itemId}', 'it-program', '${randomUUID()}', 'S2026', '${over.status ?? 'COLLECTING_DOCS'}',
                 ${over.swapLocked === true ? 'now()' : 'NULL'}, 1, now())`,
    );
    return { id, orderId, itemId };
  }

  checklistItem(
    applicationId: string,
    slotGroupId: string,
    over: { status?: string; mandatory?: boolean; phase?: string; code?: string } = {},
  ): string {
    const id = randomUUID();
    const waived = over.status === 'WAIVED';
    adminSql(
      `SET session_replication_role = replica;
       INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code, is_mandatory, status, phase, waiver_reason, waived_at)
         VALUES ('${id}', '${applicationId}', '${slotGroupId}', '${over.code ?? 'TRANSCRIPT_OF_RECORDS'}', ${over.mandatory ?? true}, '${over.status ?? 'MISSING'}',
                 '${over.phase ?? 'SUBMISSION'}', ${waived ? "'SCHOOL_WAIVED'" : 'NULL'}, ${waived ? 'now()' : 'NULL'})`,
    );
    return id;
  }

  /** The student's thread; `active` = a human takeover is on. */
  thread(applicantId: string, active: boolean): string {
    const id = randomUUID();
    adminSql(
      `INSERT INTO msg.conversation_thread (id, applicant_id, human_takeover_active, takeover_started_at, takeover_reason_code)
         VALUES ('${id}', '${applicantId}', ${active}, ${active ? 'now()' : 'NULL'}, ${active ? "'STUDENT_REQUEST'" : 'NULL'})`,
    );
    return id;
  }

  /** The live break-glass grants of an admin on a target, aged by `seconds` (the row's own clock: `granted_at` and `expires_at` move together, as if the grant had been opened earlier). */
  ageGrants(adminId: string, seconds: number): void {
    adminSql(
      `SET session_replication_role = replica;
       UPDATE ops.break_glass_grant SET granted_at = granted_at - interval '${seconds} seconds', expires_at = expires_at - interval '${seconds} seconds'
        WHERE admin_user_id = '${adminId}'`,
    );
  }
}
