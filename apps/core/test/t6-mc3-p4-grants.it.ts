import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';

/**
 * [T6-M-C3][P4 item 1, "0024 only for proven grant gaps"] the grant surface of the M3 routes, proved on the REAL catalog: every statement the break-glass, 360, document, message,
 * profile and application adapters run as `ops_api_server` is within what the role holds (0024 adds two objects and no grant but the definer's EXECUTE), and what must stay out of
 * reach is out: the `ops_admin` side, a write of a grant's lifetime or evidence, the definer for anyone but the ops-api. Each route has its own IT; this one pins the surface so a
 * revoke or a widening shows up as a failing line here and not as a 500 in an unrelated route.
 */
/** Read by COLUMN since 0034 (the secret columns are not granted); every other relation of the 360 read is table-wide. */
const BY_COLUMN = new Set(['identity.applicant', 'vault.document']);
const can = (sql: string): boolean => adminSql(sql) === 't';
const table = (priv: string, relation: string): boolean =>
  can(`SELECT has_table_privilege('ops_api_server', '${relation}', '${priv}')`);
const column = (priv: string, relation: string, col: string): boolean =>
  can(`SELECT has_column_privilege('ops_api_server', '${relation}', '${col}', '${priv}')`);
const fn = (role: string, signature: string): boolean =>
  can(`SELECT has_function_privilege('${role}', to_regprocedure('${signature}'), 'EXECUTE')`);

describe('[T6-M-C3][P4] ops_api_server holds exactly the grants the M3 routes need', () => {
  it('break-glass: it reads and inserts a grant, and may write only `revoked_at`: never the lifetime, the target or the evidence of a grant; no delete', () => {
    expect(table('SELECT', 'ops.break_glass_grant')).toBe(true);
    expect(table('INSERT', 'ops.break_glass_grant')).toBe(true);
    expect(column('UPDATE', 'ops.break_glass_grant', 'revoked_at')).toBe(true);
    for (const c of [
      'expires_at',
      'granted_at',
      'admin_user_id',
      'applicant_id',
      'document_id',
      'reason',
      'step_up_challenge_sha256',
    ])
      expect(column('UPDATE', 'ops.break_glass_grant', c), c).toBe(false);
    expect(table('DELETE', 'ops.break_glass_grant')).toBe(false);
  });

  it("the 360 read model: it reads the applicant, application, checklist, document, thread and message tables and the document-issue view (the report body stays the vault's)", () => {
    for (const relation of [
      'identity.applicant',
      'apps.application',
      'apps.checklist_item',
      'vault.document',
      'vault.document_issue_facts_v',
      'msg.conversation_thread',
      'msg.conversation_message',
    ])
      // strict: a table-wide SELECT, except the two relations that are read by column since 0034 (reviewer P2 M-2)
      expect(
        BY_COLUMN.has(relation)
          ? can(`SELECT has_any_column_privilege('ops_api_server', '${relation}', 'SELECT')`)
          : table('SELECT', relation),
        relation,
      ).toBe(true);
    // T8 0034: was a table-wide SELECT inherited from app_core; now identity.applicant and vault.document are read by column and the secret columns are out
    for (const relation of ['identity.applicant', 'vault.document'])
      expect(table('SELECT', relation), `${relation} is by column`).toBe(false);
    for (const [relation, c] of [
      ['identity.applicant', 'email_canonical_hmac'],
      ['identity.applicant', 'identity_anchor_hmac'],
      ['vault.document', 'extracted_text'],
      ['vault.document', 'icao_mrz_hmac'],
    ] as const)
      expect(column('SELECT', relation, c), `${relation}.${c}`).toBe(false);
  });

  it('application actions: the apps module writes the application and the checklist, the commerce module the dispute marker, the msg module one message; none of it needs ops_admin', () => {
    // T8 0034: was table-wide UPDATE inherited from app_core; now the columns the actions write
    expect(table('UPDATE', 'apps.application')).toBe(false);
    expect(table('UPDATE', 'apps.checklist_item')).toBe(false);
    for (const [relation, c] of [
      ['apps.application', 'status'],
      ['apps.application', 'swap_locked_at'],
      ['apps.checklist_item', 'status'],
      ['apps.checklist_item', 'waiver_reason'],
    ] as const)
      expect(column('UPDATE', relation, c), `${relation}.${c}`).toBe(true);
    expect(column('UPDATE', 'apps.application', 'applicant_id')).toBe(false);
    // the dispute marker and the obligation row are written by definers now (was: inherited UPDATE)
    expect(table('UPDATE', 'commerce.settlement_obligation')).toBe(false);
    expect(table('INSERT', 'msg.conversation_message')).toBe(true);
    // the staff message's Telegram push: one outbox row INSERTed in the same transaction (the student's chat and language are read from the applicant row)
    expect(table('INSERT', 'msg.outbox')).toBe(true);
    for (const c of ['telegram_chat_id', 'preferred_language', 'deletion_requested_at'])
      expect(column('SELECT', 'identity.applicant', c), c).toBe(true);
    expect(table('INSERT', 'compliance.checkout_attestation_log')).toBe(true);
    expect(
      can(`SELECT pg_has_role('ops_api_server', 'ops_admin', 'USAGE')`),
      'ops_api_server is not an ops_admin member',
    ).toBe(false);
  });

  it("0024: the override definer is executable by the ops-api role only (not PUBLIC, wiki_writer or telemetry_writer); the message guard is nobody's to call", () => {
    const override = 'vault.api_override_document(uuid, char, uuid, text, text)';
    expect(fn('ops_api_server', override)).toBe(true);
    for (const role of ['wiki_writer', 'telemetry_writer', 'feedback_analyst_ro', 'wiki_reader'])
      expect(fn(role, override), role).toBe(false);
    expect(can(`SELECT has_function_privilege('public', to_regprocedure('${override}'), 'EXECUTE')`)).toBe(
      false,
    );
    expect(
      can(`SELECT has_function_privilege('public', to_regprocedure('msg.guard_human_message()'), 'EXECUTE')`),
    ).toBe(false);
  });
});
