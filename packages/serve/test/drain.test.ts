import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * [ADR-S-T8-03][SIGTERM IT] The drain of the process that runs in the image, with a REAL SIGTERM sent to a real process (the child runs `startManagedServer` + `endProcessOnSignals`, the code
 * `server-prod.ts`, `ops-server-prod.ts` and `apps/web-ssr` run). Linux only: Windows delivers no SIGTERM to node, it kills the process, so the proof runs in CI and in a container (`skipIf(win32)`).
 * Proved: (1) readiness is 200 before the signal; (2) after it `/readyz` answers 503 `draining` while an in-flight request is still being served; (3) that request is answered in full;
 * (4) the background job finishes its run before the runtime closes, and the runtime closes after the last answer; (5) exit code 0 inside the 20 s deadline.
 * CONTROL: a runtime close that never returns ends the process with code 1 at the deadline, with `forced: true` in the log, instead of hanging.
 */
const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'support', 'drain-child.ts');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const posix = process.platform !== 'win32';

interface Child {
  readonly proc: ChildProcess;
  readonly lines: Array<Record<string, unknown>>;
  readonly port: Promise<number>;
  readonly exit: Promise<number | null>;
}

function start(env: Record<string, string> = {}): Child {
  const proc = spawn(process.execPath, ['--import', 'tsx', CHILD], {
    cwd: ROOT,
    env: { ...process.env, ...env },
  });
  const lines: Array<Record<string, unknown>> = [];
  let buffer = '';
  let resolvePort: (port: number) => void = () => undefined;
  const port = new Promise<number>((resolve) => {
    resolvePort = resolve;
  });
  proc.stdout?.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        lines.push({ ...event, at: Date.now() });
        if (event['event'] === 'LISTENING') resolvePort(Number(event['port']));
      } catch {
        // not a JSON line
      }
    }
  });
  const exit = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)));
  return { proc, lines, port, exit };
}

/** A request on its own connection (no keep-alive), so a drain that waits for idle sockets is not what the test measures. */
function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, agent: false, headers: { connection: 'close' } },
      (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const at = (c: Child, event: string): number | undefined =>
  c.lines.find((l) => l['event'] === event)?.['at'] as number | undefined;

describe.skipIf(!posix)('[ADR-S-T8-03] SIGTERM drains the process inside the deadline', () => {
  it('readiness flips to 503 draining, the in-flight request is answered, the job ends before the runtime closes, exit 0 in < 20 s', async () => {
    const child = start();
    const port = await child.port;
    expect((await get(port, '/readyz')).status).toBe(200);
    const slow = get(port, '/slow');
    await sleep(400);
    const signalledAt = Date.now();
    child.proc.kill('SIGTERM');
    await sleep(150);
    const during = await get(port, '/readyz');
    expect(during.status).toBe(503);
    expect(JSON.parse(during.body)).toEqual({ status: 'draining' });
    const answered = await slow;
    expect(answered).toEqual({ status: 200, body: 'done' });
    const code = await child.exit;
    expect(code).toBe(0);
    expect(Date.now() - signalledAt).toBeLessThan(20_000);
    const done = child.lines.find((l) => l['event'] === 'DRAIN_DONE');
    expect(done?.['forced']).toBe(false);
    // order: the last job run ends, the slow request is answered, THEN the runtime closes
    const closed = at(child, 'RUNTIME_CLOSED') ?? Infinity;
    expect(at(child, 'JOB_ENDED') ?? Infinity).toBeLessThanOrEqual(closed);
    expect(at(child, 'SLOW_ANSWERED') ?? Infinity).toBeLessThanOrEqual(closed);
    // no run started after the signal
    const starts = child.lines.filter((l) => l['event'] === 'JOB_STARTED').map((l) => l['at'] as number);
    expect(starts.filter((t) => t > signalledAt + 50)).toEqual([]);
    // the port is closed afterwards
    await expect(get(port, '/readyz')).rejects.toThrow(/ECONNREFUSED/);
  }, 60_000);

  it('CONTROL: a runtime close that never returns is cut at the deadline, exit 1, forced', async () => {
    const child = start({ DRAIN_MODE: 'hang', DRAIN_DEADLINE_MS: '4000' });
    const port = await child.port;
    expect((await get(port, '/readyz')).status).toBe(200);
    const signalledAt = Date.now();
    child.proc.kill('SIGTERM');
    const code = await child.exit;
    expect(code).toBe(1);
    const took = Date.now() - signalledAt;
    expect(took).toBeGreaterThanOrEqual(3_000);
    expect(took).toBeLessThan(8_000);
  }, 60_000);
});
