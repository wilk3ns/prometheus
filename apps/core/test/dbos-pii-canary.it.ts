import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { describe, expect, it } from 'vitest';
import { formsOf, makeCanaryApplicant, scanDbosCore } from '../../../packages/db/test/dbos-canary.js';

/**
 * [T6-G3][TC-18 1.4] the canary scanner of `dbos_core` (the definition of G9): discovery by `information_schema` (no table list),
 * value canaries (raw / JSON-escaped / base64, case-insensitive), the key scan, and its three failing controls. The scanner also runs
 * last in `smoke:t5` / `smoke:t6` after U-2 over the real workflows; here the controls prove it can fail.
 */
const exec = (sql: string): string => adminSql(sql);

function seedWorkflow(id: string): void {
  exec(`SET session_replication_role = replica;
    INSERT INTO dbos_core.workflow_status (workflow_uuid, created_at, updated_at, is_debounced, priority, rate_limited, was_forked_from)
    VALUES ('${id}', 0, 0, false, 0, false, false)`);
}

describe('[T6-G3][1.4] dbos_core PII canary scan', () => {
  it('forms: raw, JSON-escaped, base64 padded and unpadded, all lower-case', () => {
    expect(formsOf('Zqcanaryx "V"')).toEqual([
      'zqcanaryx "v"',
      'zqcanaryx \\"v\\"',
      Buffer.from('Zqcanaryx "V"').toString('base64').toLowerCase(),
      Buffer.from('Zqcanaryx "V"').toString('base64').replace(/=+$/, '').toLowerCase(),
    ]);
  });

  it('controls: a canary e-mail in a workflow input, {gpa_normalized_100} in a step output and a canary in an error are found in exactly those three columns; after deleting the rows the scan is 0', () => {
    const canary = makeCanaryApplicant();
    expect(scanDbosCore(exec, [canary])).toEqual([]); // the real database: nothing (the controls below are the only rows that may fail it)
    const wf = randomUUID();
    seedWorkflow(wf);
    try {
      exec(`SET session_replication_role = replica;
        INSERT INTO dbos_core.workflow_input (workflow_uuid, inputs, retention_timestamp)
          VALUES ('${wf}', '{"args":["${canary.email}"]}', 0);
        INSERT INTO dbos_core.operation_outputs (workflow_uuid, function_id, function_name, output, retention_timestamp)
          VALUES ('${wf}', 1, 'leaky-step', '{"gpa_normalized_100":"x"}', 0);
        INSERT INTO dbos_core.operation_outputs (workflow_uuid, function_id, function_name, error, retention_timestamp)
          VALUES ('${wf}', 2, 'leaky-throw', 'Error: failed for ${canary.fullName.toUpperCase()}', 0)`);
      const hits = scanDbosCore(exec, [canary]);
      const where = new Set(hits.map((h) => `${h.table}.${h.column}`));
      expect([...where].sort()).toEqual([
        'operation_outputs.error',
        'operation_outputs.output',
        'workflow_input.inputs',
      ]);
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'VALUE', what: 'email' }));
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'KEY', what: 'gpa_normalized_100' }));
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'VALUE', what: 'name' }));
    } finally {
      exec(`DELETE FROM dbos_core.operation_outputs WHERE workflow_uuid = '${wf}';
        DELETE FROM dbos_core.workflow_input WHERE workflow_uuid = '${wf}';
        DELETE FROM dbos_core.workflow_status WHERE workflow_uuid = '${wf}'`);
    }
    expect(scanDbosCore(exec, [canary])).toEqual([]);
  });
});
