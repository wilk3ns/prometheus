import { describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';

/**
 * [T6-M-C3][P3 item 2, "0024 only for proven grant gaps"][architect RBAC-MATRIX 4.3 "Probe addition"] the grant surface of the P3 routes, proved on the REAL catalog: every statement
 * the economics, inbox and studio adapters run as `ops_api_server` is within what the role already holds (so P3 adds no migration), and the privileges that must stay out of
 * its reach are out (the underlying `ops_admin` functions, the ticket's text columns, a delete of anything). Each route's behaviour has its own IT; this one pins the surface so a
 * revoke or a widening shows up as a failing line here, not as a 500 in an unrelated route.
 */
const can = (sql: string): boolean => adminSql(sql) === 't';
const table = (priv: string, relation: string): boolean =>
  can(`SELECT has_table_privilege('ops_api_server', '${relation}', '${priv}')`);
const column = (priv: string, relation: string, col: string): boolean =>
  can(`SELECT has_column_privilege('ops_api_server', '${relation}', '${col}', '${priv}')`);
const fn = (signature: string): boolean =>
  can(`SELECT has_function_privilege('ops_api_server', to_regprocedure('${signature}'), 'EXECUTE')`);

describe('[T6-M-C3][P3] ops_api_server holds exactly the grants the P3 routes need (no 0024)', () => {
  it('M1 tickets: SELECT, and UPDATE on the six transition columns only; no DELETE, no INSERT, no write of the category, the summary or the dedupe key', () => {
    expect(table('SELECT', 'ops.discrepancy_ticket')).toBe(true);
    for (const c of [
      'status',
      'assignee_admin_id',
      'resolution_note',
      'resolved_by_admin_id',
      'resolved_at',
      'updated_at',
    ])
      expect(column('UPDATE', 'ops.discrepancy_ticket', c), c).toBe(true);
    for (const c of ['category', 'summary_struct', 'dedupe_key', 'applicant_id', 'priority', 'created_at'])
      expect(column('UPDATE', 'ops.discrepancy_ticket', c), c).toBe(false);
    expect(table('DELETE', 'ops.discrepancy_ticket')).toBe(false);
    expect(table('INSERT', 'ops.discrepancy_ticket')).toBe(false);
  });

  it('manual refund: the request row (six columns, never the status), the leg, the drive timer, the cap read, the self-approval definer and the pending ticket', () => {
    for (const c of ['id', 'group_key', 'category', 'order_id', 'order_item_id', 'amount_eur_cents'])
      expect(column('INSERT', 'commerce.refund_approval_request', c), c).toBe(true);
    for (const c of [
      'status',
      'approved_at',
      'approved_by_admin_id',
      'approver_role',
      'step_up_challenge_sha256',
    ])
      expect(column('INSERT', 'commerce.refund_approval_request', c), `${c} is the definer's`).toBe(false);
    expect(table('INSERT', 'commerce.settlement_obligation')).toBe(true);
    expect(table('INSERT', 'apps.due_timer')).toBe(true);
    expect(table('SELECT', 'ops.admin_user')).toBe(true);
    expect(column('SELECT', 'ops.admin_user', 'refund_cap_eur_cents')).toBe(true);
    expect(fn('commerce.api_self_approve_manual_refund(uuid,uuid,char,text)')).toBe(true);
    expect(fn('ops.raise_ticket(uuid,text,text,text,uuid,uuid,text,timestamptz,jsonb,boolean)')).toBe(true);
  });

  it('sibling hold: the override insert (its trigger proves the step-up), the credit-ledger definers, the signals and the buyer lock', () => {
    expect(table('INSERT', 'ops.sibling_card_override')).toBe(true);
    expect(table('SELECT', 'commerce.fraud_identity_signal')).toBe(true);
    expect(fn('commerce.credit_transition(uuid,uuid,text,text,text)')).toBe(true);
    expect(table('INSERT', 'commerce.credit_ledger'), 'the ledger is written through its definers only').toBe(
      false,
    );
    expect(table('UPDATE', 'commerce.credit_ledger')).toBe(false);
    expect(
      can(`SELECT has_any_column_privilege('ops_api_server', 'identity.applicant', 'UPDATE')`),
      'FOR NO KEY UPDATE on the buyer (L1)',
    ).toBe(true);
  });

  it('promo mint: the promo table through app_core; the pinned discount is a column CHECK, not a grant', () => {
    expect(table('INSERT', 'commerce.promo_code')).toBe(true);
    expect(
      adminSql(
        `SELECT count(*) FROM pg_constraint WHERE conrelid = 'commerce.promo_code'::regclass AND pg_get_constraintdef(oid) LIKE '%discount_eur_cents = 2000%'`,
      ),
    ).toBe('1');
  });

  it('PII redaction, mail resend and settlement resolution: only the api_* wrappers, never the ops_admin functions they delegate to', () => {
    expect(fn('compliance.api_redact_order_pii(uuid,char,uuid,text)')).toBe(true);
    expect(fn('commerce.api_enqueue_mail(uuid,char,uuid,text)')).toBe(true);
    expect(
      fn(
        'commerce.api_resolve_obligation(uuid,char,uuid,text,timestamptz,integer,text,text,text,text,boolean)',
      ),
    ).toBe(true);
    expect(fn('compliance.redact_order_pii(uuid,text)')).toBe(false);
    expect(fn('commerce.ops_enqueue_mail(uuid,text)')).toBe(false);
    expect(fn('commerce.ops_lock_applicant_for_obligation(uuid)')).toBe(false);
    expect(
      fn('ops.assert_step_up_in_tx(uuid,char,text)'),
      'the assertion is called only by the migrator-owned definers',
    ).toBe(false);
    expect(table('UPDATE', 'commerce.settlement_resolution_audit')).toBe(false);
    expect(table('DELETE', 'commerce.settlement_resolution_audit')).toBe(false);
  });

  it('M4/M5 reads: the Wiki revisions, schema candidates, universities and the applications; no write on any of them', () => {
    for (const t of ['wiki.node_revision', 'wiki.schema_candidate', 'wiki.university', 'apps.application'])
      expect(table('SELECT', t), t).toBe(true);
    for (const t of ['wiki.node_revision', 'wiki.schema_candidate', 'wiki.university'])
      for (const p of ['INSERT', 'UPDATE', 'DELETE']) expect(table(p, t), `${p} ${t}`).toBe(false);
  });
});
