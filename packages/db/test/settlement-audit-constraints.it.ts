import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { adminSql } from './admin-sql.js';

/**
 * [T5-G2][U-T4-6][ENG-T5 section 2] `commerce.settlement_resolution_audit`: after stripping the allowed prefix and every
 * non-alphanumeric, an IBAN-shaped reference is refused for ALL FIVE prefixes (23514), and a service role can never be the
 * recorded `login_role`. FKs and triggers are bypassed inside a rolled-back transaction: only the CHECKs are under test.
 */
const settle = (externalRef: string, loginRole: string | null = null): string =>
  [
    'BEGIN',
    'SET LOCAL session_replication_role = replica',
    `INSERT INTO commerce.settlement_resolution_audit
       (id, obligation_id, action, operator_id, resolution, external_ref, note_code, payee_verified_same_as_payer, login_role)
     VALUES ('${randomUUID()}', '${randomUUID()}', 'SETTLE', 'finance.anna', 'PAID_MANUALLY', '${externalRef}',
             'BANK_TRANSFER_CONFIRMED_BY_FINANCE', true, ${loginRole === null ? 'NULL' : `'${loginRole}'`})`,
    'ROLLBACK',
  ].join('; ');

const outcome = (sql: string): string => {
  try {
    adminSql(sql);
    return 'ACCEPTED';
  } catch (error) {
    const text = String((error as { stderr?: string }).stderr ?? error);
    return (
      /violates check constraint "(chk_settlement_res_audit_[a-z_]+)"/.exec(text)?.[1] ??
      `ERROR: ${text.slice(0, 160)}`
    );
  }
};

describe('[T5-G2][U-T4-6] settlement_resolution_audit external_ref / login_role', () => {
  it.each([
    'lhv:EE38-2200-2210-1234-5678',
    're_EE382200221012345678',
    'dp_EE38-2200-2210-1234-5678',
    'pi_EE382200221012345678',
    'lhv:EE38_2200_2210_1234_5678',
  ])('refuses the IBAN-shaped reference %s (23514)', (ref) => {
    expect(outcome(settle(ref))).toBe('chk_settlement_res_audit_external_ref');
  });

  it.each(['wise:123456789', 'lhv:REF-20261206', 're_abcdefgh12', 'dp_abcdefgh12', 'pi_abcdefgh12'])(
    'accepts the plain reference %s (control)',
    (ref) => {
      expect(outcome(settle(ref))).toBe('ACCEPTED');
    },
  );

  it.each(['app_core', 'wiki_writer', 'dbos_sys', 'PUBLIC'])(
    'refuses the service role %s as login_role',
    (role) => {
      expect(outcome(settle('wise:123456789', role))).toBe('chk_settlement_res_audit_login_role');
    },
  );

  it('accepts a human login role and a NULL one (control)', () => {
    expect(outcome(settle('wise:123456789', 'ops_local'))).toBe('ACCEPTED');
    expect(outcome(settle('wise:123456789', null))).toBe('ACCEPTED');
  });
});
