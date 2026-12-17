import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SWEEP_JOB_NAMES } from '../src/bootstrap.js';
import { coreJobs } from '../src/serve/core-jobs.js';

/**
 * [R1 cycle 2][guardrail: production behaviour unchanged] The harness leaves the global evaluators out of `sweep()` through ONE option of the composition (`withoutSweepJobs`, a test seam like
 * `wrapAdapters`). These tests hold the other side: no entry sets it, the production schedule calls `sweep()` with nothing, the job table is exactly the named list, and both ops-api entries
 * start the jobs `openOpsApi` returns (opening the runtime starts no clock any more).
 */
const SRC = join(import.meta.dirname, '..', 'src');
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
  });

describe('[R1 cycle 2] production still runs every job', () => {
  it('only bootstrap.ts mentions withoutSweepJobs: no entry, no composition, no module can switch a sweep job off', () => {
    const mentions = walk(SRC)
      .filter((file) => readFileSync(file, 'utf8').includes('withoutSweepJobs'))
      .map((file) => relative(SRC, file).replaceAll('\\', '/'));
    expect(mentions).toEqual(['bootstrap.ts']);
  });

  it('the production sweep job calls runtime.sweep() with no argument, and the schedule is the three jobs of the core process', async () => {
    const sweep = vi.fn((...args: unknown[]) => Promise.resolve({ args }));
    const dispatcher = { runOnce: vi.fn(() => Promise.resolve()) };
    const drain = { drainOnce: vi.fn(() => Promise.resolve()) };
    const jobs = coreJobs(
      { sweep, msg: { dispatcher }, telemetry: { drain } } as unknown as Parameters<typeof coreJobs>[0],
      { sweepIntervalMs: 60_000, outboxIntervalMs: 5_000, telemetryDrainIntervalMs: 5_000 },
    );
    expect(jobs.map((job) => job.name)).toEqual(['sweep', 'outbox', 'telemetry-drain']);
    await jobs[0]!.run();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep.mock.calls[0]).toEqual([]);
  });

  it('the job table of the sweep is exactly SWEEP_JOB_NAMES (the table is `satisfies Record<SweepJobName, ...>`: a job added or dropped without the list fails to compile)', () => {
    const source = read('bootstrap.ts');
    const table = source.slice(
      source.indexOf('return runSweepJobs('),
      source.indexOf('satisfies Record<SweepJobName'),
    );
    const keys = [...table.matchAll(/^\s{10}([a-zA-Z]+): (?:async )?\(\) =>/gm)].map((match) => match[1]);
    expect(keys).toEqual([...SWEEP_JOB_NAMES]);
    expect(new Set(SWEEP_JOB_NAMES).size).toBe(SWEEP_JOB_NAMES.length);
  });

  it('both ops-api entries start the jobs that openOpsApi returns, and the composition starts no timer of its own', () => {
    expect(read('ops-server-prod.ts')).toContain('jobs: runtime.jobs');
    expect(read('ops-server.ts')).toContain('startBackgroundJobs(runtime.jobs)');
    const composition = read('composition/ops-api.ts');
    expect(composition).not.toMatch(/\.start\(|setInterval/);
    expect(composition).toMatch(/name: 'admin-challenge-purge'/);
    expect(composition).toMatch(/name: 'curator-rejection-watch'/);
  });
});
