import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CHILD = fileURLToPath(new URL('./support/dbos-survival-child.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

interface Outcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}
const run = (mode: string): Promise<Outcome> =>
  new Promise((resolve) => {
    const secrets = process.env['SECRETS_DIR'] ?? '';
    const p = spawn(process.execPath, ['--import', 'tsx', CHILD, mode], {
      cwd: ROOT,
      env: {
        ...process.env,
        DBOS_SYS_PASSWORD: readFileSync(join(secrets, 'dbos_sys_db_password'), 'utf8').trim(),
      },
    });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    p.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });

/**
 * [T4-G2][consult item 4] DBOS runs on its own pool as `dbos_sys` (direct connection). 50 `pg_terminate_backend`
 * rounds against every dbos_sys backend must not kill the process, the workflow (DBOS.sleep + queued step) must
 * complete, health must answer within 10 s and no error-swallowing process hook may be installed. Failing controls
 * (each in its own child): a bare pg.Pool without an error listener, and DBOS given a custom pool without one.
 */
describe('[T4-G2] DBOS dbos_sys survives backend termination', () => {
  it('50 pg_terminate_backend rounds: process alive, workflow completes, health < 10 s, no swallowing process hooks', async () => {
    const r = await run('dbos');
    expect(r.code, r.stderr.slice(-600)).toBe(0);
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as {
      ok: boolean;
      status: string;
      killed: number;
      healthMs: number;
      before: { uncaught: number; unhandled: number };
      after: { uncaught: number; unhandled: number };
    };
    expect(out.ok).toBe(true);
    expect(out.status).toBe('SUCCESS');
    expect(out.killed).toBeGreaterThan(0);
    expect(out.healthMs).toBeLessThan(10_000);
    // the process-level hooks DBOS/our code installed: none that could swallow an error
    expect(out.after.uncaught).toBe(out.before.uncaught);
    expect(out.after.unhandled).toBe(out.before.unhandled);
  }, 120_000);

  it('control (a): a bare pg.Pool without an error listener loses its idle backend and the process exits with code 1', async () => {
    const r = await run('bare-pool');
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/terminating connection due to administrator command|57P01/);
    expect(r.stdout).not.toContain('survived');
  }, 60_000);

  it('control (b): DBOS handed a custom systemDatabasePool without a listener crashes under the same kill loop', async () => {
    const r = await run('custom-pool');
    expect(r.code, 'the hazard must be reachable for the passing test to mean anything').not.toBe(0);
    expect(r.stderr).toMatch(/terminating connection due to administrator command|57P01/);
  }, 120_000);
});
