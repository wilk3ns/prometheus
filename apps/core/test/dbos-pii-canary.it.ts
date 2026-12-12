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
  it('[TC-22 TQ4] the passport validity date: its three forms (ISO, MRZ, epoch-ms) and the key `expiry` with a date are found; the verdict word `expiry: PARKED|NONE` is not', () => {
    const canary = makeCanaryApplicant();
    const wf = randomUUID();
    seedWorkflow(wf);
    try {
      const out = (n: number, name: string, json: string) =>
        exec(`SET session_replication_role = replica;
          INSERT INTO dbos_core.operation_outputs (workflow_uuid, function_id, function_name, output, retention_timestamp)
            VALUES ('${wf}', ${n}, '${name}', '${json}', 0)`);
      out(1, 'ok-compact', '{"verdict":{"status":"VALIDATED","expiry":"PARKED"}}');
      out(2, 'ok-spaced', '{"verdict": {"status": "VALIDATED", "expiry": "NONE"}}');
      out(3, 'ok-escaped', '{"x":"{\\"expiry\\":\\"PARKED\\"}"}');
      expect(scanDbosCore(exec, [canary])).toEqual([]);
      out(4, 'leak-iso', '{"expiry":"2031-04-17"}');
      out(5, 'leak-ms', '{"n":1934150400000}');
      out(6, 'leak-mrz', '{"zone":"AZE310417"}');
      out(7, 'leak-key', '{"expiresOnMs":1}');
      const hits = scanDbosCore(exec, [canary]);
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'KEY', what: 'expiry' }));
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'KEY', what: 'expiresOnMs' }));
      for (const what of ['expiry', 'expiryMs', 'expiryMrz'])
        expect(hits).toContainEqual(expect.objectContaining({ kind: 'VALUE', what }));
    } finally {
      exec(`DELETE FROM dbos_core.operation_outputs WHERE workflow_uuid = '${wf}';
        DELETE FROM dbos_core.workflow_status WHERE workflow_uuid = '${wf}'`);
    }
    expect(scanDbosCore(exec, [canary])).toEqual([]);
  });
  it('[T6-M-C3 P3] a digit-only needle is a whole number: an epoch-ms, a UUID or a digest that merely contains the digits is not a leak, and every form of a real leak still is', () => {
    const canary = makeCanaryApplicant();
    const needle = '310417'; // the MRZ form of the canary's passport validity date
    const wf = randomUUID();
    seedWorkflow(wf);
    const put = (n: number, json: string) =>
      exec(`SET session_replication_role = replica;
        INSERT INTO dbos_core.operation_outputs (workflow_uuid, function_id, function_name, output, retention_timestamp)
          VALUES ('${wf}', ${n}, 'digit-control-${n}', '${json}', 0)`);
    const wipe = () => exec(`DELETE FROM dbos_core.operation_outputs WHERE workflow_uuid = '${wf}'`);
    const sha = `e${needle}`.padEnd(64, 'a');
    const noise = [
      '{"json":1796310417123,"__dbos_serializer":"superjson"}', // epoch milliseconds that contain the digits (the P2 full-run failure)
      '{"id":"0197a1b2-c3d4-7e31-8041-7e310417b1c2"}', // a UUID
      `{"input_sha256":"${sha}"}`, // a digest
    ];
    const leaks = [
      `{"x":"${needle}"}`, // bare
      '{"zone":"AZE310417"}', // behind letters, as an MRZ zone writes it
      '{"line":"F3104176<<<<<<<<"}', // the date field followed by its check digit
      '{"n":"[310417]"}',
    ];
    try {
      noise.forEach((json, i) => put(i + 1, json));
      // the failing control: the old plain-substring rule finds the digits in every one of them, so this fixture is a real false positive
      expect(
        Number(
          exec(
            `SELECT count(*) FROM dbos_core.operation_outputs WHERE workflow_uuid = '${wf}' AND position('${needle}' in output) > 0`,
          ),
        ),
      ).toBe(noise.length);
      expect(scanDbosCore(exec, [canary]), 'noise is not a leak').toEqual([]);
      wipe();
      for (const json of leaks) {
        put(1, json);
        expect(scanDbosCore(exec, [canary]), json).toContainEqual(
          expect.objectContaining({ kind: 'VALUE', what: 'expiryMrz' }),
        );
        wipe();
      }
      // a longer run of digits (the digits inside an 8-digit number) is another number
      put(1, '{"n":"73104179"}');
      expect(scanDbosCore(exec, [canary])).toEqual([]);
    } finally {
      exec(`DELETE FROM dbos_core.operation_outputs WHERE workflow_uuid = '${wf}';
        DELETE FROM dbos_core.workflow_status WHERE workflow_uuid = '${wf}'`);
    }
  });
});
