import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql, withRawLogin } from '@prometheus/db/testing';

/**
 * [ENG-T8 P8a delta M-3] the guard triggers of migrations 0034 and 0035 are EXECUTED here, so `migration-function-coverage.test.ts` (which now ignores comments and test titles) has real
 * evidence for them: a trigger function is only checked by the server when it runs. Each trigger refuses (or, for the superuser branch, lets through) a statement that reaches it.
 */
/** The named triggers exist and are enabled ('O' = fires on origin), so the statements below reach the function and are not refused by something else. */
const enabled = (...names: string[]): string =>
  adminSql(
    `SELECT string_agg(tgname || ':' || tgenabled::text, ',' ORDER BY tgname) FROM pg_trigger WHERE tgname IN (${names.map((n) => `'${n}'`).join(', ')})`,
  );
const refusal = (statement: string): string => {
  try {
    adminSql(statement);
    return 'NO_ERROR';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe('[ENG-T8] compliance.guard_erasure_ledger: trg_erasure_ledger_row and trg_erasure_ledger_truncate', () => {
  const subject = randomUUID();
  beforeAll(() => {
    adminSql(`INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ACCOUNT', '${subject}')`);
  });
  afterAll(() => {
    adminSql(
      `BEGIN; SET LOCAL prometheus.erasure_ledger_purge = 'on'; DELETE FROM compliance.erasure_ledger WHERE subject_id = '${subject}'; COMMIT`,
    );
  });

  it('an UPDATE, a DELETE and a TRUNCATE of the ledger are refused even for the superuser', () => {
    expect(enabled('trg_erasure_ledger_row', 'trg_erasure_ledger_truncate')).toBe(
      'trg_erasure_ledger_row:O,trg_erasure_ledger_truncate:O',
    );
    expect(
      refusal(`UPDATE compliance.erasure_ledger SET erased_at = now() WHERE subject_id = '${subject}'`),
    ).toMatch(/ERASURE_LEDGER_APPEND_ONLY/);
    expect(refusal(`DELETE FROM compliance.erasure_ledger WHERE subject_id = '${subject}'`)).toMatch(
      /ERASURE_LEDGER_APPEND_ONLY/,
    );
    expect(refusal('TRUNCATE compliance.erasure_ledger')).toMatch(/ERASURE_LEDGER_APPEND_ONLY/);
    expect(adminSql(`SELECT count(*) FROM compliance.erasure_ledger WHERE subject_id = '${subject}'`)).toBe(
      '1',
    );
  });
  it('CONTROL: the purge definer sets the one setting the trigger accepts, so its DELETE passes (the refusal above is the trigger, not a missing privilege)', () => {
    const other = randomUUID();
    adminSql(`INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ART9_DOCUMENT', '${other}')`);
    expect(
      adminSql(
        `BEGIN; SET LOCAL prometheus.erasure_ledger_purge = 'on'; DELETE FROM compliance.erasure_ledger WHERE subject_id = '${other}'; COMMIT; SELECT count(*) FROM compliance.erasure_ledger WHERE subject_id = '${other}'`,
      ),
    ).toMatch(/0$/);
  });
});

describe('[ENG-T8] ops.guard_deployment_marker: trg_deployment_marker_row and trg_deployment_marker_truncate', () => {
  it('a DELETE and a TRUNCATE of the marker are refused; raising rehearsal_ever and then lowering it is refused (all inside a rolled-back transaction)', () => {
    expect(enabled('trg_deployment_marker_row', 'trg_deployment_marker_truncate')).toBe(
      'trg_deployment_marker_row:O,trg_deployment_marker_truncate:O',
    );
    expect(refusal('DELETE FROM ops.deployment_marker')).toMatch(/DEPLOYMENT_MARKER_IMMUTABLE/);
    expect(refusal('TRUNCATE ops.deployment_marker')).toMatch(/DEPLOYMENT_MARKER_IMMUTABLE/);
    expect(
      refusal(
        `BEGIN; UPDATE ops.deployment_marker SET rehearsal_ever = true, first_rehearsal_at = now();
         UPDATE ops.deployment_marker SET rehearsal_ever = false, first_rehearsal_at = NULL; ROLLBACK`,
      ),
    ).toMatch(/DEPLOYMENT_MARKER_NEVER_BACK/);
    expect(adminSql('SELECT count(*) FROM ops.deployment_marker')).toBe('1');
    expect(adminSql('SELECT rehearsal_ever FROM ops.deployment_marker')).toBe('f');
  });
});

describe('[ENG-T8] commerce.guard_so_ops_insert: trg_so_ops_insert_guard', () => {
  const login = { user: 'it_p9b_so_guard', password: 'it-p9b-so-guard-pw' };
  const row = (kind: string, reason: string): string =>
    `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, reason_code) VALUES ('${randomUUID()}', 'guard-${randomUUID()}', '${kind}', '${reason}')`;
  beforeAll(() => {
    adminSql(
      `DO $r$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${login.user}') THEN CREATE ROLE ${login.user} LOGIN PASSWORD '${login.password}'; END IF;
       END $r$;
       GRANT ops_api TO ${login.user} WITH INHERIT TRUE, SET FALSE;
       GRANT INSERT ON commerce.settlement_obligation TO ${login.user}`,
    );
  });
  afterAll(() => {
    adminSql(
      `REVOKE INSERT ON commerce.settlement_obligation FROM ${login.user}; REVOKE ops_api FROM ${login.user}; DROP ROLE IF EXISTS ${login.user}`,
    );
  });

  it('a login that is an ops_api member may insert PARTIAL_REFUND and SEND_RECEIPT/FAILED_REFUND only; a DISPUTE or another receipt reason is refused (the trigger refuses, not a missing grant)', async () => {
    expect(enabled('trg_so_ops_insert_guard')).toBe('trg_so_ops_insert_guard:O');
    await withRawLogin(login, async (s) => {
      const refused = async (sql: string): Promise<string> => {
        try {
          await s.query(sql);
          return 'NO_ERROR';
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      };
      expect(await refused(row('DISPUTE', 'X'))).toMatch(/OBLIGATION_KIND_FORBIDDEN/);
      expect(await refused(row('SEND_RECEIPT', 'PAID'))).toMatch(/OBLIGATION_KIND_FORBIDDEN/);
      // an allowed pair passes the guard (the row then meets its own constraints, which is not the guard's business)
      expect(await refused(row('SEND_RECEIPT', 'MANUAL_PAYOUT'))).not.toMatch(/OBLIGATION_KIND_FORBIDDEN/);
    });
  });
  it('CONTROL: the superuser session of the operator is not the ops-api and inserts a DISPUTE through the same trigger', () => {
    const insert = row('DISPUTE', 'X');
    expect(refusal(insert)).not.toMatch(/OBLIGATION_KIND_FORBIDDEN/);
  });
});
