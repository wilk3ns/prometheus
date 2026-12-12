import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminSql } from '@prometheus/db/testing';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  makeCanaryApplicant,
  scanDbosCore,
  type CanaryApplicant,
} from '../../../packages/db/test/dbos-canary.js';
import {
  call,
  completionBody,
  openHarness,
  signInOidc,
  type Harness,
  type Session,
} from './support/core-it.js';

const CHILD = fileURLToPath(new URL('./support/dbos-canary-child.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

interface ChildResult {
  readonly family: string;
  readonly runs: ReadonlyArray<{ workflowId: string; outcome: unknown }>;
}
/** One family of workflows in its own process (its own DBOS registration and its own executor id: the harness's engine is not disturbed). */
const runFamily = (family: string, canary: CanaryApplicant): Promise<ChildResult> =>
  new Promise((resolve, reject) => {
    const secrets = process.env['SECRETS_DIR'] ?? '';
    const p = spawn(process.execPath, ['--import', 'tsx', CHILD, family], {
      cwd: ROOT,
      env: {
        ...process.env,
        DBOS_SYS_PASSWORD: readFileSync(join(secrets, 'dbos_sys_db_password'), 'utf8').trim(),
        DBOS__VMID: `canary-${family}-${randomUUID().slice(0, 8)}`,
        CANARY: JSON.stringify(canary),
      },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('close', (code) => {
      if (code !== 0) reject(new Error(`${family} exited ${String(code)}: ${err.slice(-800)}`));
      else resolve(JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as ChildResult);
    });
  });

const exec = (sql: string): string => adminSql(sql);
const count = (sql: string): number => Number(exec(sql));

/** Removes every dbos_core row of a control workflow (the scanner must be clean again afterwards). */
function deleteWorkflowRows(workflowId: string): void {
  const tables = exec(
    `SELECT table_name FROM information_schema.columns WHERE table_schema = 'dbos_core' AND column_name = 'workflow_uuid' AND table_name <> 'workflow_status'`,
  )
    .split('\n')
    .filter((t) => /^[a-z_]+$/.test(t));
  for (const t of tables) exec(`DELETE FROM dbos_core."${t}" WHERE workflow_uuid = '${workflowId}'`);
  exec(`DELETE FROM dbos_core.workflow_status WHERE workflow_uuid = '${workflowId}'`);
}

/**
 * [T6-G3][TC-18 1.4][TC-22 TQ4][reviewer H-4] a canary applicant through the REAL workflows: WF-02 (eligible, ineligible / Scenario A,
 * ops-review), WF-04 (passport, general document), WF-07 and WF-11 on the real DBOS engine with in-memory port fakes carrying the canary
 * values (name, e-mail, phone, FIN, passport number, MRZ, date of birth, GPA, the passport validity date 2031-04-17), then the real U-2
 * cascade of the canary's account, then the dynamic `dbos_core` scan (value + key scan) must find nothing. CONTROL: one deliberately leaky
 * workflow seeded in-test is found, in the input, the step output and the error.
 */
describe('[T6-G3][H-4] dbos_core canary through the real workflows, then U-2', () => {
  let session: Session;
  const canary = makeCanaryApplicant();

  /**
   * The harness is closed while the child processes run: the engine's queues are global (a queue worker of the harness would pick up the
   * WF-04 sandbox child of a child process and run it against the harness's own stores).
   */
  async function withHarness<T>(work: (h: Harness) => Promise<T>): Promise<T> {
    const h = await openHarness();
    try {
      return await work(h);
    } finally {
      await h.close();
    }
  }

  beforeAll(async () => {
    session = await withHarness(async (h) => {
      const s = await signInOidc(h, 'GOOGLE', `sub-canary-${randomUUID()}`, canary.email);
      const done = await call(h, 'PUT', '/api/v1/profile/completion', {
        token: s.accessToken,
        body: completionBody({ full_name_latin: canary.fullName, dob: canary.dob }),
      });
      expect(done.status).toBe(200);
      return s;
    });
  }, 120_000);

  it('WF-02 x3, WF-04 x2, WF-07 x3, WF-11 complete with the expected outcomes, record steps, and after U-2 the scan finds nothing', async () => {
    expect(scanDbosCore(exec, [canary]), 'the engine tables start clean').toEqual([]);
    const results = new Map<string, ChildResult>();
    for (const family of ['wf02', 'wf04p', 'wf04g', 'wf07', 'wf11'])
      results.set(family, await runFamily(family, canary));
    const outcomes = (f: string): unknown[] => results.get(f)?.runs.map((r) => r.outcome) ?? [];
    expect(outcomes('wf02')).toEqual(['COLLECTING_DOCS', 'INELIGIBLE_CHOICE_PENDING', 'OPS_NODE_MISSING']);
    expect(outcomes('wf04p'), JSON.stringify(results.get('wf04p'))).toEqual(['VALIDATED']);
    expect(outcomes('wf04g'), JSON.stringify(results.get('wf04g'))).toEqual(['VALIDATED']);
    expect(outcomes('wf07')).toEqual(['SENT', 'SENT', 'SENT', 3]);
    expect(outcomes('wf11')).toEqual([true]);

    // the workflows really ran on the engine and checkpointed steps (so a clean scan means something)
    for (const [name, min] of [
      ['WF-02.ResolveBlueprint', 3],
      ['WF-04.DocumentValidate', 2],
      ['WF-07.Notice', 3],
      ['WF-11.VoicePostCall', 1],
    ] as const) {
      expect(
        count(`SELECT count(*) FROM dbos_core.workflow_status WHERE name = '${name}'`),
        name,
      ).toBeGreaterThanOrEqual(min);
    }
    for (const prefix of ['blueprint:', 'wf04:', 'notice:', 'voice-post-call:'])
      expect(
        count(
          `SELECT count(*) FROM dbos_core.operation_outputs WHERE workflow_uuid LIKE '${prefix}%' AND output IS NOT NULL`,
        ),
        prefix,
      ).toBeGreaterThan(0);

    // U-2: the canary's account is erased; dbos_core survives it, so it must never have held the canary
    const del = await withHarness((h) =>
      call(h, 'DELETE', '/api/v1/account', { token: session.accessToken, body: { confirm: true } }),
    );
    expect(del.status).toBe(204);
    expect(count(`SELECT count(*) FROM identity.applicant WHERE id = '${session.applicantId}'`)).toBe(0);

    expect(scanDbosCore(exec, [canary])).toEqual([]);
  }, 300_000);

  it('CONTROL: a deliberately leaky workflow (canary e-mail in the input, a snapshot key in a step output, the canary name in an error) is found in all three; the scan is clean again once its rows are deleted', async () => {
    const leaked = await runFamily('leaky', canary);
    const workflowId = leaked.runs[0]?.workflowId ?? '';
    expect(leaked.runs[0]?.outcome).toBe('LEAKED');
    try {
      const hits = scanDbosCore(exec, [canary]);
      const where = new Set(hits.map((x) => `${x.table}.${x.column}`));
      expect(where).toContain('workflow_input.inputs');
      expect(where).toContain('operation_outputs.output');
      expect(where).toContain('operation_outputs.error');
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'VALUE', what: 'email' }));
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'VALUE', what: 'name' }));
      expect(hits).toContainEqual(expect.objectContaining({ kind: 'KEY', what: 'gpa_normalized_100' }));
    } finally {
      deleteWorkflowRows(workflowId);
    }
    expect(scanDbosCore(exec, [canary])).toEqual([]);
  }, 120_000);
});
