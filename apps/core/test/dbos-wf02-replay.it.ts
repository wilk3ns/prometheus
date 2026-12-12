import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminSql } from '@prometheus/db/testing';
import { describe, expect, it } from 'vitest';

const WF02_CHILD = fileURLToPath(new URL('./support/dbos-wf02-child.ts', import.meta.url));
const WF04_CHILD = fileURLToPath(new URL('./support/dbos-wf04-redrive-child.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

interface Child {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}
const spawnChild = (script: string, args: string[], extraEnv: Record<string, string>): Promise<Child> =>
  new Promise((resolve) => {
    const secrets = process.env['SECRETS_DIR'] ?? '';
    const p = spawn(process.execPath, ['--import', 'tsx', script, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        DBOS_SYS_PASSWORD: readFileSync(join(secrets, 'dbos_sys_db_password'), 'utf8').trim(),
        ...extraEnv,
      },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('close', (code) => resolve({ code, out, err }));
  });
/**
 * A child process that launches the engine RECOVERS every PENDING workflow of its executor and application version, whoever started it:
 * the unfinished `blueprint:*` runs an earlier FILE left behind (vitest runs previously failed files first) would then be executed by this
 * child's fakes and counted by the effect log (`applies: 2` instead of 1). Each child run starts from an engine with nothing foreign pending.
 */
const quiesceForeignWorkflows = (): void => {
  adminSql(
    `UPDATE dbos_core.workflow_status SET status = 'CANCELLED' WHERE status IN ('PENDING','ENQUEUED')`,
  );
};
const lastJson = <T>(c: Child): T => JSON.parse(c.out.trim().split('\n').at(-1) ?? '{}') as T;

interface Recorded {
  readonly outcome: string;
  readonly steps: readonly string[];
  readonly rows: number;
  readonly applies: number;
  readonly runs: number;
  readonly status: string;
}
type Scenario = 'ELIGIBLE' | 'RECHECK';

/**
 * One WF-02 run. `crashBefore` kills the first process (SIGKILL by itself) at the entry of that step; a second process then joins the
 * run through the sweep path. `resetWiki` is the CONTROL: the Wiki "forgets" how far it had answered, so the restarted run reads different
 * nodes than the first process did.
 */
async function wf02Run(
  scenario: Scenario,
  crashBefore: string | null,
  opts: { resetWiki?: boolean } = {},
): Promise<Recorded> {
  quiesceForeignWorkflows();
  const dir = mkdtempSync(join(tmpdir(), 'wf02-replay-'));
  const env = { CURSOR_FILE: join(dir, 'cursor'), EFFECT_LOG: join(dir, 'effects') };
  const app = randomUUID();
  const id = `blueprint:${app}:1`;
  try {
    if (crashBefore !== null) {
      const first = await spawnChild(WF02_CHILD, [scenario, app], { ...env, CRASH_BEFORE: crashBefore });
      expect(first.code, `the first process must die at '${crashBefore}': ${first.err.slice(-400)}`).not.toBe(
        0,
      );
      expect(first.out).not.toContain('"outcome"');
      // the engine's table shows an unfinished run under the deterministic id
      expect(adminSql(`SELECT status FROM dbos_core.workflow_status WHERE workflow_uuid = '${id}'`)).toBe(
        'PENDING',
      );
      if (opts.resetWiki === true) rmSync(env.CURSOR_FILE);
    }
    const last = await spawnChild(WF02_CHILD, [scenario, app], env);
    expect(last.code, last.err.slice(-600)).toBe(0);
    const { outcome } = lastJson<{ outcome: string }>(last);
    const steps = adminSql(
      `SELECT coalesce(string_agg(function_name, ',' ORDER BY function_id), '') FROM dbos_core.operation_outputs WHERE workflow_uuid = '${id}'`,
    ).split(',');
    return {
      outcome,
      steps,
      rows: Number(
        adminSql(`SELECT count(*) FROM dbos_core.operation_outputs WHERE workflow_uuid = '${id}'`),
      ),
      applies: existsSync(env.EFFECT_LOG)
        ? readFileSync(env.EFFECT_LOG, 'utf8').split('\n').filter(Boolean).length
        : 0,
      runs: Number(
        adminSql(
          `SELECT count(*) FROM dbos_core.workflow_status WHERE workflow_uuid LIKE 'blueprint:${app}:%'`,
        ),
      ),
      status: adminSql(`SELECT status FROM dbos_core.workflow_status WHERE workflow_uuid = '${id}'`),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * [T6-G3][TC-18 1.3][TC-18 6.3][reviewer H-1] recorded replay of the slimmed WF-02 on the REAL DBOS engine: the process is killed after
 * `compile-0`, after `apply` and inside a RECHECK round, restarted through the WF-21 sweep path (the same `blueprint:{app}:{attempt}`
 * id), and must finish with the outcome, the ordered step names and the step count of an uninterrupted run, each effect once.
 */
describe('[T6-G3][H-1] WF-02 recorded replay across a process kill (real DBOS)', () => {
  it('ELIGIBLE: killed after compile-0 and after apply, the restarted run equals the uninterrupted one; apply ran exactly once', async () => {
    const baseline = await wf02Run('ELIGIBLE', null);
    expect(baseline.outcome).toBe('COLLECTING_DOCS');
    expect(baseline.steps.slice(0, 4)).toEqual(['load', 't0', 'resolve-0', 'compile-0']);
    expect(baseline.steps).toContain('apply');
    expect(baseline.applies).toBe(1);

    for (const crashBefore of ['apply', 'notify-plan']) {
      const replayed = await wf02Run('ELIGIBLE', crashBefore);
      expect(replayed, `killed before ${crashBefore}`).toEqual(baseline);
      // 6.3: the sweep joined the one run; it did not start a second
      expect(replayed.runs).toBe(1);
      expect(replayed.status).toBe('SUCCESS');
    }
  }, 180_000);

  it('RECHECK: killed inside the RECHECK round (after the durable pause, and before the second compile) the run equals the uninterrupted one', async () => {
    const baseline = await wf02Run('RECHECK', null);
    expect(baseline.outcome).toBe('COLLECTING_DOCS');
    expect(baseline.steps).toEqual(
      expect.arrayContaining(['compile-0', 'DBOS.sleep', 'resolve-1', 'compile-1', 'apply']),
    );
    expect(baseline.steps.indexOf('DBOS.sleep')).toBeGreaterThan(baseline.steps.indexOf('compile-0'));
    for (const crashBefore of ['resolve-1', 'compile-1']) {
      const replayed = await wf02Run('RECHECK', crashBefore);
      expect(replayed, `killed before ${crashBefore}`).toEqual(baseline);
    }
  }, 180_000);

  it('CONTROL: when the Wiki forgets how far it had answered, the restarted run reads other nodes and the comparison FAILS (the assertion can see a divergence)', async () => {
    const baseline = await wf02Run('RECHECK', null);
    const diverged = await wf02Run('RECHECK', 'resolve-1', { resetWiki: true });
    expect(diverged).not.toEqual(baseline);
    expect(diverged.steps.length).toBeGreaterThan(baseline.steps.length);
  }, 180_000);

  it('[M-6] WF-04 re-drive: a run started long ago and still PENDING is left alone (engine table); the pre-6.3 clock-bucket sweep CONTROL would have started a duplicate', async () => {
    quiesceForeignWorkflows();
    const c = await spawnChild(WF04_CHILD, [], {});
    expect(c.code, c.err.slice(-600)).toBe(0);
    const r = lastJson<{
      newPlan: { kind: string };
      oldWouldRestart: boolean;
      oldStates: string[];
      afterCancel: { kind: string; run?: number };
    }>(c);
    expect(r.newPlan).toEqual({ kind: 'SKIP_ACTIVE' });
    // CONTROL: the old probe looked at [0, run, run-1, run-2] only; run 1 is outside that window
    expect(r.oldStates).toEqual(['NONE', 'NONE', 'NONE', 'NONE']);
    expect(r.oldWouldRestart).toBe(true);
    // once the run is gone the next run id follows the highest one
    expect(r.afterCancel).toEqual({ kind: 'RESTART', run: 2 });
  }, 120_000);
});
