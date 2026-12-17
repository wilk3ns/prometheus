import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchApp,
  plainHttp,
  startBackgroundJobs,
  stopJobsThenClose,
  startManagedServer,
  type ManagedServer,
} from '../src/index.js';

/**
 * [ADR-S-T8-03] `/readyz` and the drain, in process (the real-SIGTERM proof is `drain.test.ts`, Linux). Readiness is 200 only while every check passes and the process is not draining; the answer
 * names the failing checks and never their errors. The drain stops the jobs after their run in flight, closes the runtime last, and is idempotent.
 */
const started: ManagedServer[] = [];
afterEach(async () => {
  for (const s of started.splice(0)) await s.shutdown('test-cleanup');
});

const boot = async (over: Partial<Parameters<typeof startManagedServer>[0]> = {}) => {
  const events: string[] = [];
  const server = await startManagedServer({
    service: 'unit',
    app: fetchApp(() => new Response('app')),
    transport: plainHttp,
    port: 0,
    hostname: '127.0.0.1',
    checks: [],
    jobs: [],
    closeRuntime: () => {
      events.push('runtime-closed');
      return Promise.resolve();
    },
    log: () => undefined,
    drainDeadlineMs: 10_000,
    ...over,
  });
  started.push(server);
  return { server, events, url: (p: string) => `http://127.0.0.1:${server.port}${p}` };
};

describe('[ADR-S-T8-03] /readyz', () => {
  it('200 ready when every check passes; the app answers every other path', async () => {
    const { url } = await boot({ checks: [{ name: 'database', check: () => Promise.resolve() }] });
    const ready = await fetch(url('/readyz'));
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready', service: 'unit' });
    expect(await (await fetch(url('/anything'))).text()).toBe('app');
  });

  it('503 unready names the failing checks (sorted) and never their error text; a check that hangs fails by timeout', async () => {
    const { url } = await boot({
      checks: [
        {
          name: 'valkey',
          check: () => Promise.reject(new Error('rediss://:secret-pw@valkey ECONNREFUSED')),
        },
        { name: 'database', check: () => new Promise<void>(() => undefined) },
        { name: 'engine', check: () => Promise.resolve() },
      ],
    });
    const res = await fetch(url('/readyz'));
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: 'unready', failed: ['database', 'valkey'] });
    expect(text).not.toContain('secret-pw');
  }, 15_000);

  it('503 draining the moment the drain starts, while the server still answers; POST /readyz is the app, not readiness', async () => {
    const { server, url } = await boot();
    expect((await fetch(url('/readyz'))).status).toBe(200);
    expect(await (await fetch(url('/readyz'), { method: 'POST' })).text()).toBe('app');
    const done = server.shutdown('test');
    expect(server.draining).toBe(true);
    await done;
  });
});

describe('[ADR-S-T8-03] drain', () => {
  it('stops the schedule, waits for the run in flight, closes the runtime last, exits 0 and is idempotent', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const { server } = await boot({
      jobs: [
        {
          name: 'tick',
          intervalMs: 20,
          run: () => {
            order.push('run-start');
            return new Promise<void>((resolve) => {
              release = () => {
                order.push('run-end');
                resolve();
              };
            });
          },
          onError: () => undefined,
        },
      ],
      closeRuntime: () => {
        order.push('runtime-closed');
        return Promise.resolve();
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const first = server.shutdown('a');
    const second = server.shutdown('b');
    expect(second).toBe(first);
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['run-start']);
    release();
    expect(await first).toBe(0);
    expect(order).toEqual(['run-start', 'run-end', 'runtime-closed']);
  });

  it('a failing runtime close is reported by the exit code (1), not swallowed', async () => {
    const { server } = await boot({
      closeRuntime: () => Promise.reject(new Error('pool.end failed')),
    });
    expect(await server.shutdown('test')).toBe(1);
  });

  it('a job that throws keeps its schedule and reports to onError', async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const { server } = await boot({
      jobs: [
        {
          name: 'flaky',
          intervalMs: 10,
          run: () => {
            runs += 1;
            return Promise.reject(new Error('boom'));
          },
          onError: (e) => errors.push(e),
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 120));
    await server.shutdown('test');
    expect(runs).toBeGreaterThan(1);
    expect(errors.length).toBe(runs);
  });
});

describe('[R1 M-9] readiness is cached for 1-2 s and concurrent probes share one evaluation', () => {
  const counting = () => {
    const calls = { database: 0, valkey: 0 };
    const checks = [
      {
        name: 'database',
        check: async () => {
          calls.database += 1;
          await new Promise((r) => setTimeout(r, 60));
        },
      },
      {
        name: 'valkey',
        check: () => {
          calls.valkey += 1;
          return Promise.resolve();
        },
      },
    ];
    return { calls, checks };
  };

  it('50 concurrent probes cost ONE evaluation of each check; a probe inside the window costs none; one after it costs one', async () => {
    const { calls, checks } = counting();
    const { url } = await boot({ checks, readinessCacheMs: 400 });
    const answers = await Promise.all(Array.from({ length: 50 }, () => fetch(url('/readyz'))));
    expect(answers.map((a) => a.status)).toEqual(Array.from({ length: 50 }, () => 200));
    expect(calls).toEqual({ database: 1, valkey: 1 });
    await fetch(url('/readyz'));
    expect(calls).toEqual({ database: 1, valkey: 1 });
    await new Promise((r) => setTimeout(r, 450));
    await fetch(url('/readyz'));
    expect(calls).toEqual({ database: 2, valkey: 2 });
  });

  it('CONTROL: with the cache off, probes in sequence evaluate every time (the counter above measures the cache)', async () => {
    const { calls, checks } = counting();
    const { url } = await boot({ checks, readinessCacheMs: 0 });
    for (let i = 0; i < 5; i += 1) await fetch(url('/readyz'));
    expect(calls.database).toBe(5);
  });

  it('the cache never hides a drain: the answer turns 503 draining at once, inside the window', async () => {
    const { checks } = counting();
    const { server, url } = await boot({ checks, readinessCacheMs: 60_000 });
    expect((await fetch(url('/readyz'))).status).toBe(200);
    const done = server.shutdown('test');
    const during = await fetch(url('/readyz')).catch(() => undefined);
    if (during !== undefined) expect(await during.json()).toEqual({ status: 'draining' });
    await done;
  });
});

describe('[R1 M-8] the process stops claiming new work when the drain starts, inside the deadline', () => {
  it('stopClaiming runs at the start of the drain, before the server stops accepting and before the runtime closes', async () => {
    const order: string[] = [];
    const { server } = await boot({
      stopClaiming: () => {
        order.push('claims-stopped');
        return Promise.resolve();
      },
      closeRuntime: () => {
        order.push('runtime-closed');
        return Promise.resolve();
      },
    });
    expect(await server.shutdown('test')).toBe(0);
    expect(order).toEqual(['claims-stopped', 'runtime-closed']);
  });

  it('it runs BESIDE the HTTP drain, so a slow in-flight request and the driver wait together, not one after the other', async () => {
    let claimsDoneAt = 0;
    let requestDoneAt = 0;
    const { server, url } = await boot({
      app: fetchApp(async () => {
        await new Promise((r) => setTimeout(r, 600));
        requestDoneAt = Date.now();
        return new Response('slow');
      }),
      stopClaiming: async () => {
        await new Promise((r) => setTimeout(r, 600));
        claimsDoneAt = Date.now();
      },
    });
    const inflight = fetch(url('/x'));
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    const code = await server.shutdown('test');
    await inflight;
    expect(code).toBe(0);
    expect(Math.abs(claimsDoneAt - requestDoneAt)).toBeLessThan(300);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('a driver that never stops is cut at deadline minus the close reserve: the runtime still closes and the exit code is 1', async () => {
    const events: string[] = [];
    const { server } = await boot({
      drainDeadlineMs: 7_000,
      stopClaiming: () => new Promise<void>(() => undefined),
      closeRuntime: () => {
        events.push('runtime-closed');
        return Promise.resolve();
      },
      log: (e) => events.push(String(e['event'])),
    });
    const started = Date.now();
    expect(await server.shutdown('test')).toBe(1);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(900);
    expect(took).toBeLessThan(3_000);
    expect(events).toContain('DRAIN_CLAIMS_OVERRUN');
    expect(events).toContain('runtime-closed');
  }, 20_000);
});

describe('[ADR-S-T8-03] the drain does not wait for idle keep-alive sockets', () => {
  it('a request in flight when the drain starts is answered in full and the drain ends right after it, not at the keep-alive timeout', async () => {
    const { server, url } = await boot({
      app: fetchApp(async () => {
        await new Promise((r) => setTimeout(r, 300));
        return new Response('late');
      }),
    });
    const inflight = fetch(url('/x'));
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    const code = await server.shutdown('test');
    const answered = await inflight;
    expect(answered.status).toBe(200);
    expect(await answered.text()).toBe('late');
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});

describe('[R1 cycle 2] startBackgroundJobs (a process with no managed server runs its schedule through the same runner)', () => {
  it('runs a job on its interval, never overlaps it, ignores a job with interval 0, and stop() waits for the run in flight', async () => {
    let runs = 0;
    let overlapped = false;
    let inFlight = false;
    let finished = false;
    const lines: Record<string, unknown>[] = [];
    const schedule = startBackgroundJobs(
      [
        {
          name: 'tick',
          intervalMs: 10,
          run: async () => {
            if (inFlight) overlapped = true;
            inFlight = true;
            runs += 1;
            await new Promise((resolve) => setTimeout(resolve, 35));
            inFlight = false;
            finished = true;
          },
          onError: () => undefined,
        },
        {
          name: 'off',
          intervalMs: 0,
          run: () => Promise.reject(new Error('must not run')),
          onError: () => undefined,
        },
      ],
      (event) => lines.push(event),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    await schedule.stop();
    // one JOB_STARTED line for the job that has an interval, none for the one that is off
    expect(lines).toEqual([{ event: 'JOB_STARTED', job: 'tick', intervalMs: 10 }]);
    expect(runs).toBeGreaterThanOrEqual(1);
    expect(overlapped).toBe(false);
    expect(inFlight).toBe(false);
    expect(finished).toBe(true);
    const after = runs;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runs).toBe(after);
  });
});

describe('[R1 cycle 2] a managed server logs one JOB_STARTED per job, and a failed schedule stop does not keep the runtime open', () => {
  it('startManagedServer: one JOB_STARTED line per job with an interval, under its service name', async () => {
    const lines: Record<string, unknown>[] = [];
    const { server } = await boot({
      service: 'unit',
      log: (line) => void lines.push(line as Record<string, unknown>),
      jobs: [
        { name: 'purge', intervalMs: 600_000, run: () => Promise.resolve(), onError: () => undefined },
        { name: 'watch', intervalMs: 60_000, run: () => Promise.resolve(), onError: () => undefined },
        { name: 'off', intervalMs: 0, run: () => Promise.resolve(), onError: () => undefined },
      ],
    });
    await server.shutdown('test');
    expect(lines.filter((l) => l['event'] === 'JOB_STARTED')).toEqual([
      { service: 'unit', event: 'JOB_STARTED', job: 'purge', intervalMs: 600_000 },
      { service: 'unit', event: 'JOB_STARTED', job: 'watch', intervalMs: 60_000 },
    ]);
  });

  it('stopJobsThenClose: a schedule whose stop() rejects is logged and the runtime is still closed', async () => {
    const lines: Record<string, unknown>[] = [];
    let closed = 0;
    await stopJobsThenClose(
      { stop: () => Promise.reject(new TypeError('a run in flight threw')) },
      () => {
        closed += 1;
        return Promise.resolve();
      },
      (event) => void lines.push(event),
    );
    expect(closed).toBe(1);
    expect(lines).toEqual([{ event: 'JOBS_STOP_FAILED', error: 'TypeError' }]);
  });

  it('CONTROL: the chain the dev entry had (`schedule.stop().then(close)`) never closes the runtime when stop() rejects', async () => {
    let closed = 0;
    const schedule = { stop: () => Promise.reject(new Error('x')) };
    await schedule
      .stop()
      .then(() => {
        closed += 1;
      })
      .catch(() => undefined);
    expect(closed).toBe(0);
  });
});
