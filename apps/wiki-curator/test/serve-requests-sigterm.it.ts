import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { applyLocalDefaults } from '../../../scripts/env.mjs';

/**
 * [T6-M-C3][P2 item 5][carry: real-SIGTERM IT for serve-requests][guardrails: ops runtime survives an orchestrator stop; the CB-04 quarantine loop must end cleanly] the REAL
 * `serve-requests` process (the CLI, not the loop function) receives a REAL SIGTERM: it stops its loops, waits for the runs in flight, closes the durable runtime and EXITS 0 inside the
 * orchestrator's stop grace. CONTROL: a process that is not served (its handler never installed) dies by the signal, which is what a missing handler would look like to this test.
 *
 * POSIX only: Windows has no SIGTERM to deliver (`kill` terminates the process outright), so the test runs on the Linux CI runner and is skipped on a Windows host.
 */
vi.setConfig({ testTimeout: 120_000 });

const CURATOR = fileURLToPath(new URL('../', import.meta.url));
const posix = process.platform !== 'win32';

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
}

/** Starts `args` under the local env, waits until `ready` matches its output (or `settleMs` passes), signals it and returns how it ended. */
async function runAndSignal(
  args: readonly string[],
  ready: RegExp | undefined,
  signal: NodeJS.Signals,
): Promise<{ exit: Exit; stoppedInMs: number }> {
  const child = spawn(process.execPath, args, {
    cwd: CURATOR,
    env: applyLocalDefaults({ ...process.env, NODE_ENV: 'test' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  const ended = new Promise<Exit>((resolve) =>
    child.once('exit', (code, sig) => resolve({ code, signal: sig, output })),
  );
  const started = Date.now();
  while (Date.now() - started < 60_000 && child.exitCode === null) {
    if (ready === undefined ? Date.now() - started > 8_000 : ready.test(output)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  expect(child.exitCode, `the process exited before the signal: ${output}`).toBeNull();
  const sent = Date.now();
  child.kill(signal);
  const exit = await ended;
  return { exit: { ...exit, output }, stoppedInMs: Date.now() - sent };
}

describe.skipIf(!posix)('[T6-M-C3][carry] serve-requests under a real SIGTERM', () => {
  const serve = ['--conditions=@prometheus/source', '--import', 'tsx', 'src/cli.ts', 'serve-requests'];

  it('exits 0 within the stop grace (25 s) and logs no abandoned run', async () => {
    const { exit, stoppedInMs } = await runAndSignal(serve, undefined, 'SIGTERM');
    expect(exit.signal, exit.output).toBeNull();
    expect(exit.code, exit.output).toBe(0);
    expect(stoppedInMs).toBeLessThan(25_000);
    expect(exit.output).not.toContain('WIKI_RUNS_LEFT_TO_ABANDON_SWEEP');
  });

  it('[control] a plain Node process without the handler dies BY the signal, with no exit code', async () => {
    const { exit } = await runAndSignal(['-e', 'setInterval(() => undefined, 1000)'], undefined, 'SIGTERM');
    expect(exit.signal).toBe('SIGTERM');
    expect(exit.code).toBeNull();
  });
});
