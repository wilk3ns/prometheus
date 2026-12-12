import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminSql } from '@prometheus/db/testing';
import { describe, expect, it } from 'vitest';

const CHILD = fileURLToPath(new URL('./support/dbos-sanitize-child.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

interface Run {
  kind: string;
  workflowId: string;
  name: string;
  message?: string;
  sqlState?: string | null;
}
const run = (): Promise<{ code: number | null; out: string; err: string }> =>
  new Promise((resolve) => {
    const secrets = process.env['SECRETS_DIR'] ?? '';
    const p = spawn(process.execPath, ['--import', 'tsx', CHILD], {
      cwd: ROOT,
      env: {
        ...process.env,
        DBOS_SYS_PASSWORD: readFileSync(join(secrets, 'dbos_sys_db_password'), 'utf8').trim(),
      },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('close', (code) => resolve({ code, out, err }));
  });

/** Every recorded copy of an error of one workflow: its step rows and the workflow row itself, in `dbos_core`. */
const recorded = (workflowId: string, needle: string): number =>
  Number(
    adminSql(
      `SELECT (SELECT count(*) FROM dbos_core.operation_outputs WHERE workflow_uuid = '${workflowId}' AND error ILIKE '%${needle}%')
            + (SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid = '${workflowId}' AND error ILIKE '%${needle}%')
            + (SELECT count(*) FROM dbos_core.workflow_output WHERE workflow_uuid = '${workflowId}' AND error ILIKE '%${needle}%')`,
    ),
  );
const rows = (workflowId: string): number =>
  Number(
    adminSql(
      `SELECT (SELECT count(*) FROM dbos_core.operation_outputs WHERE workflow_uuid = '${workflowId}' AND error IS NOT NULL)
            + (SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid = '${workflowId}' AND error IS NOT NULL)
            + (SELECT count(*) FROM dbos_core.workflow_output WHERE workflow_uuid = '${workflowId}' AND error IS NOT NULL)`,
    ),
  );

const settled = async (workflowId: string): Promise<void> => {
  for (let i = 0; i < 50 && rows(workflowId) === 0; i += 1) await new Promise((r) => setTimeout(r, 100));
};

/**
 * [T6-G3][TC-18 1.2.3][reviewer H-3] error sanitation through the REAL engine: a step failure is recorded in `dbos_core` (and survives the
 * U-2 erasure), so only a constant-message class of the PII-free registry may pass; anything else becomes `DurableStepFailed(step,
 * SQLSTATE)` with no cause. CONTROL: the same throw through a bare `DBOS.runStep` records the canary (the scan finds it).
 */
describe('[T6-G3][H-3] durable error sanitation (real DBOS)', () => {
  it('LEAK / SQLSTATE become DurableStepFailed with the canary nowhere in dbos_core; REGISTERED passes unchanged; the bare runStep CONTROL records the canary', async () => {
    const r = await run();
    expect(r.code, r.err.slice(-600)).toBe(0);
    const { canary, runs } = JSON.parse(r.out.trim().split('\n').at(-1) ?? '{}') as {
      canary: string;
      runs: Run[];
    };
    const by = (kind: string): Run =>
      runs.find((x) => x.kind === kind) ?? { kind, workflowId: '', name: 'MISSING' };
    try {
      // the thrown errors the caller sees
      expect(by('LEAK')).toMatchObject({
        name: 'DurableStepFailed',
        message: 'durable step failed: probe',
        sqlState: null,
      });
      expect(by('SQLSTATE')).toMatchObject({ name: 'DurableStepFailed', sqlState: '23505' });
      expect(by('REGISTERED')).toMatchObject({
        name: 'RegisteredConstant',
        message: 'a constant message of the PII-free registry',
      });
      for (const kind of ['LEAK', 'SQLSTATE', 'REGISTERED'])
        expect(JSON.stringify(by(kind)), kind).not.toContain(canary);
      // what the engine RECORDED: errors exist (the step retried, the workflow failed) and none holds the canary
      for (const kind of ['LEAK', 'SQLSTATE', 'REGISTERED']) {
        expect(rows(by(kind).workflowId), `${kind} recorded errors`).toBeGreaterThan(0);
        expect(recorded(by(kind).workflowId, canary), `${kind} canary in dbos_core`).toBe(0);
      }
      // architect A-1: a workflow-BODY throw is sanitised too; the unfunnelled registration is the control
      expect(by('WF_LEAK')).toMatchObject({
        name: 'DurableWorkflowFailed',
        message: 'durable workflow failed: SanitationBodyProbe',
        sqlState: '23505',
      });
      expect(JSON.stringify(by('WF_LEAK'))).not.toContain(canary);
      await settled(by('WF_LEAK').workflowId); // the workflow-level error lands in dbos_core.workflow_output asynchronously
      expect(rows(by('WF_LEAK').workflowId)).toBeGreaterThan(0);
      expect(recorded(by('WF_LEAK').workflowId, canary), 'WF_LEAK canary in dbos_core').toBe(0);
      await settled(by('WF_RAW').workflowId);
      expect(by('WF_RAW').message).toContain(canary);
      expect(recorded(by('WF_RAW').workflowId, canary), 'WF_RAW control records the canary').toBeGreaterThan(
        0,
      );
      // CONTROL: the funnel bypassed leaks the canary into both tables
      expect(by('RAW')).toMatchObject({ name: 'DurableWorkflowFailed' }); // the body guard also covers the bypassed step
      expect(recorded(by('RAW').workflowId, canary)).toBeGreaterThan(0);
    } finally {
      for (const x of runs)
        adminSql(
          `DELETE FROM dbos_core.operation_outputs WHERE workflow_uuid = '${x.workflowId}';
           DELETE FROM dbos_core.workflow_output WHERE workflow_uuid = '${x.workflowId}';
           DELETE FROM dbos_core.workflow_status WHERE workflow_uuid = '${x.workflowId}'`,
        );
    }
  }, 120_000);
});
