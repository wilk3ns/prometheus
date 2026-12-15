import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { adminSql } from './admin-sql.js';

const MIGRATION = readFileSync(
  fileURLToPath(
    new URL(
      '../../../db/migrations/2026120700011_t5_migrator_blueprint_vault_and_commerce.sql',
      import.meta.url,
    ),
  ),
  'utf8',
);
const DOWN = MIGRATION.slice(MIGRATION.indexOf('-- migrate:down'));
const GUARD = /DO \$\$\s*BEGIN\s*IF EXISTS[\s\S]*?END \$\$;/.exec(DOWN)?.[0] ?? '';

const U = '00000000-0000-4000-8000-000000000001';
const H = 'a'.repeat(64);

/** One seed per branch of the 0011 down guard; every row only has to satisfy NOT NULL / CHECK (FKs are bypassed). */
const BRANCHES: Record<string, string> = {
  compiled_blueprint: `INSERT INTO apps.compiled_blueprint (id, composite_key, program_season_spec_id, origin_equivalency_rule_id, wiki_versions_json, wiki_versions_hash, compiler_version, payload_json) VALUES ('${U}', 'k', '${U}', '${U}', '{}', '${H}', 4, '{}')`,
  checklist_item: `INSERT INTO apps.checklist_item (id, application_id, slot_group_id, requirement_code) VALUES ('${U}', '${U}', '${U}', 'r')`,
  slot_group: `INSERT INTO apps.slot_group (id, applicant_id, requirement_code) VALUES ('${U}', '${U}', 'r')`,
  wiki_verify_request: `INSERT INTO apps.wiki_verify_request (layer, node_key, season, expected_version) VALUES ('CITY', 'k', 's', 1)`,
  vault_document: `INSERT INTO vault.document (id, applicant_id, slot_group_id, document_type, size_bytes, mime) VALUES ('${U}', '${U}', '${U}', 'PASSPORT_BIO', 1, 'application/pdf')`,
  cdr_output: `INSERT INTO vault.cdr_output (out_sha256, input_sha256) VALUES ('${H}', '${H}')`,
  cdr_preview: `INSERT INTO vault.cdr_preview (preview_sha256, input_sha256) VALUES ('${H}', '${H}')`,
  essay_review: `INSERT INTO vault.essay_review (id, document_id, applicant_id, draft_sha256, comments_json, prompt_version) VALUES ('${U}', '${U}', '${U}', '${H}', '[]', 'v1')`,
  blob_erasure_queue: `INSERT INTO vault.blob_erasure_queue (bucket, object_key) VALUES ('quarantine', 'doc/${U}/q')`,
  metered_call: `INSERT INTO vault.metered_call (idempotency_key, applicant_id, subsystem, slot_group_id, season_code) VALUES ('k', '${U}', 'DOC_VLM', '${U}', 's')`,
  stage6_attestation: `INSERT INTO compliance.checkout_attestation_log (id, order_id, kind, locale, field_digests_json, prev_record_sha256, record_sha256) VALUES ('${U}', '${U}', 'STAGE6_SUBMITTED', 'en', '{}', '${H}', '${H}')`,
  swap_delta_order: `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, order_kind, swap_from_order_item_id) VALUES ('${U}', 'PRM-2026-AAAAAAAAAA', 's', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{}', '${H}', 'PENDING_PAYMENT', 'EE', 'PRE_STS_BETA', 100, 100, 100, now(), 'SWAP_DELTA', '${U}')`,
  vat_credit_note_order: `INSERT INTO commerce."order" (id, order_ref, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, vat_eur_cents, vat_credit_note_eur_cents, payment_window_expires_at) VALUES ('${U}', 'PRM-2026-AAAAAAAAAA', 's', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{}', '${H}', 'PAID', 'EE', 'PRE_STS_BETA', 100, 100, 80, 20, 5, now())`,
  blueprint_timer: `INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, run_at) VALUES ('${U}', 'BLUEPRINT_CONSOLIDATE_3M', 'k', '${U}', now())`,
  application_blueprint: `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, state_version) VALUES ('${U}', '${U}', '${U}', '${U}', 'p', '${U}', 's', 2)`,
  application_portal_url: `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, portal_url) VALUES ('${U}', '${U}', '${U}', '${U}', 'p', '${U}', 's', 'https://x')`,
  application_attempt: `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, blueprint_attempt) VALUES ('${U}', '${U}', '${U}', '${U}', 'p', '${U}', 's', 2)`,
  application_reasons: `INSERT INTO apps.application (id, applicant_id, order_id, order_item_id, program_id, program_season_spec_id, admission_season, eligibility_reasons_json) VALUES ('${U}', '${U}', '${U}', '${U}', 'p', '${U}', 's', '["GPA_BELOW_MIN"]')`,
  quarantine_reason: `INSERT INTO wiki.node_revision (id, layer, node_key, version, actor, after_json, reason, quarantine_reason_code) VALUES ('${U}', 'CITY', 'k', 1, 'HUMAN', '{}', 'r', 'OTHER')`,
};

/** The integration database is shared by the whole run: inside the rolled-back transaction every guarded table is emptied first. */
const CLEAN = [
  'DELETE FROM apps.compiled_blueprint',
  'DELETE FROM apps.checklist_item',
  'DELETE FROM apps.slot_group',
  'DELETE FROM apps.wiki_verify_request',
  'DELETE FROM vault.document',
  'DELETE FROM vault.cdr_output',
  'DELETE FROM vault.cdr_preview',
  'DELETE FROM vault.essay_review',
  'DELETE FROM vault.blob_erasure_queue',
  'DELETE FROM vault.metered_call',
  "DELETE FROM compliance.checkout_attestation_log WHERE kind = 'STAGE6_SUBMITTED'",
  'DELETE FROM commerce."order" WHERE order_kind = \'SWAP_DELTA\' OR swap_from_order_item_id IS NOT NULL OR swap_target_application_id IS NOT NULL',
  'UPDATE commerce."order" SET vat_credit_note_eur_cents = 0 WHERE vat_credit_note_eur_cents > 0',
  "DELETE FROM apps.due_timer WHERE kind = 'BLUEPRINT_CONSOLIDATE_3M'",
  `UPDATE apps.application SET compiled_blueprint_id = NULL, eligibility_verdict = NULL, matched_profile_snapshot_json = NULL,
     portal_url = NULL, sends_email_notifications = true, official_deadline_at = NULL, receipt_document_id = NULL,
     portal_reminders_enabled = true, next_portal_reminder_at = NULL, decision_outcome = NULL, decided_at = NULL, state_version = 1,
     blueprint_attempt = 1, eligibility_reasons_json = NULL`,
  'UPDATE wiki.node_revision SET quarantine_reason_code = NULL WHERE quarantine_reason_code IS NOT NULL',
];

function run(seed: string | null): string {
  return adminSql(
    [
      'BEGIN',
      'SET LOCAL session_replication_role = replica',
      ...CLEAN,
      ...(seed === null ? [] : [seed]),
      GUARD,
      'ROLLBACK',
    ].join('; '),
  );
}

describe('[A6] 0011 down guard (23514) covers every branch', () => {
  it('extracts the guard block from the migration text', () => {
    expect(GUARD).toContain('MIGRATION_0011_DOWN_UNSAFE_DATA_PRESENT');
  });

  it('control: on empty tables the guard passes', () => {
    expect(() => run(null)).not.toThrow();
  });

  it.each(Object.entries(BRANCHES))(
    'branch %s refuses the rollback with MIGRATION_0011_DOWN_UNSAFE_DATA_PRESENT',
    (_name, seed) => {
      let message = '';
      try {
        run(seed);
      } catch (error) {
        message = String((error as { stderr?: string }).stderr ?? error);
      }
      expect(message).toContain('MIGRATION_0011_DOWN_UNSAFE_DATA_PRESENT');
    },
  );
});
