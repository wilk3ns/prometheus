import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AiConfig, CoreConfig } from '@prometheus/config';
import { openCoreRuntime, SWEEP_JOB_NAMES } from '../src/bootstrap.js';
import type { CoreAdapters } from '../src/composition/adapters.js';
import { coreJobs, logSweepJobsRegistered } from '../src/serve/core-jobs.js';
import { noBootChecks } from '../src/composition/dev-boot-checks.js';

/**
 * [R1 cycle 2][ENG-T8 P6-0 C] The production composition has NO way to leave a sweep job out: the option is not in the type of `openCoreRuntime`, the job table is data of the runtime
 * (`sweepJobs`), and the integration harness filters a copy of it in test code. `pnpm typecheck` fails with "Unused '@ts-expect-error' directive" if an option comes back. The other tests
 * hold the rest: the production schedule calls `sweep()` with nothing, the table is exactly the named list, both entries log how many jobs they run, and both ops-api entries start the
 * jobs `openOpsApi` returns (opening the runtime starts no clock).
 */
declare const config: CoreConfig;
declare const ai: AiConfig;
declare const adapters: CoreAdapters;

export function aProductionEntryCannotLeaveASweepJobOut(): void {
  // @ts-expect-error the options of the composition carry no sweep filter; a production entry that sets one does not compile
  void openCoreRuntime(config, ai, adapters, noBootChecks, { withoutSweepJobs: ['breakers'] });
}

const SRC = join(import.meta.dirname, '..', 'src');
const read = (path: string): string => readFileSync(join(SRC, path), 'utf8');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith('.ts') ? [path] : [];
  });

describe('[R1 cycle 2] production still runs every job', () => {
  it('no source file names a way to switch a sweep job off, and the runtime filters nothing: `sweep()` is `runSweepJobs` over the whole table', () => {
    const mentions = walk(SRC)
      .filter((file) => /withoutSweepJobs|without\s*:\s*readonly/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file).replaceAll('\\', '/'));
    expect(mentions).toEqual([]);
    expect(read('bootstrap.ts')).toMatch(/sweep: \(\) => runSweepJobs\(sweepJobs\)/);
  });

  it('both core entries log SWEEP_JOBS_REGISTERED once, with the count of the table, before they start serving', () => {
    for (const entry of ['server-prod.ts', 'server.ts']) {
      const source = read(entry);
      expect(source, entry).toContain('logSweepJobsRegistered(runtime)');
      expect(source.indexOf('logSweepJobsRegistered(runtime)'), entry).toBeLessThan(
        source.indexOf('startManagedServer('),
      );
    }
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
    try {
      logSweepJobsRegistered({
        sweepJobs: Object.fromEntries(
          SWEEP_JOB_NAMES.map((name) => [name, () => Promise.resolve({})]),
        ) as never,
      });
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({
      service: 'core',
      event: 'SWEEP_JOBS_REGISTERED',
      count: SWEEP_JOB_NAMES.length,
    });
  });

  it('the production sweep job calls runtime.sweep() with no argument, and the schedule is the five jobs of the core process (no setting turns the last two off)', async () => {
    const sweep = vi.fn((...args: unknown[]) => Promise.resolve({ args }));
    const dispatcher = { runOnce: vi.fn(() => Promise.resolve()) };
    const drain = { drainOnce: vi.fn(() => Promise.resolve()) };
    const securityWatch = {
      stepUps: { run: vi.fn(() => Promise.resolve()) },
      opsLocks: { run: vi.fn(() => Promise.resolve()) },
    };
    const jobs = coreJobs(
      { sweep, msg: { dispatcher }, telemetry: { drain }, securityWatch } as unknown as Parameters<
        typeof coreJobs
      >[0],
      { sweepIntervalMs: 60_000, outboxIntervalMs: 5_000, telemetryDrainIntervalMs: 5_000 },
    );
    expect(jobs.map((job) => `${job.name} ${String(job.intervalMs)}`)).toEqual([
      'sweep 60000',
      'outbox 5000',
      'telemetry-drain 5000',
      'step-up-verify 250',
      'ops-lock-watchdog 5000',
    ]);
    await jobs[3]!.run();
    expect(securityWatch.stepUps.run).toHaveBeenCalledTimes(1);
    await jobs[4]!.run();
    expect(securityWatch.opsLocks.run).toHaveBeenCalledTimes(1);
    await jobs[0]!.run();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep.mock.calls[0]).toEqual([]);
  });

  describe('a security job that fails', () => {
    /** The two jobs over one scripted `run`, and the lines they log; a tick is what the schedule of `@prometheus/serve` makes of it. */
    async function withSecurityJobs(
      work: (event: string, tick: (failure?: Error) => Promise<void>, lines: string[]) => Promise<void>,
    ): Promise<void> {
      const run = vi.fn(() => Promise.resolve());
      const jobs = coreJobs(
        { securityWatch: { stepUps: { run }, opsLocks: { run } } } as unknown as Parameters<
          typeof coreJobs
        >[0],
        { sweepIntervalMs: 60_000, outboxIntervalMs: 5_000, telemetryDrainIntervalMs: 5_000 },
      );
      const lines: string[] = [];
      const collect = (line: string): void => void lines.push(line);
      const spies = [
        vi.spyOn(console, 'error').mockImplementation(collect),
        vi.spyOn(console, 'log').mockImplementation(collect),
      ];
      try {
        for (const [name, event] of [
          ['step-up-verify', 'STEP_UP_VERIFY'],
          ['ops-lock-watchdog', 'OPS_LOCK_WATCHDOG'],
        ] as const) {
          const job = jobs.find((j) => j.name === name);
          if (job === undefined) throw new Error(`no job ${name}`);
          lines.length = 0;
          const tick = async (failure?: Error): Promise<void> => {
            if (failure !== undefined) run.mockRejectedValueOnce(failure);
            await job.run().catch((error: unknown) => job.onError(error));
          };
          await work(event, tick, lines);
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    it('[R5 L-5] logs one P1 line, another when it fails differently, and one when it works again', async () => {
      await withSecurityJobs(async (event, tick, lines) => {
        await tick();
        for (let i = 0; i < 4; i += 1) await tick(new Error('db down'));
        await tick(new TypeError('another'));
        for (let i = 0; i < 2; i += 1) await tick();
        expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
          { service: 'core', event: `${event}_FAILED`, severity: 'P1', error: 'Error' },
          { service: 'core', event: `${event}_FAILED`, severity: 'P1', error: 'TypeError' },
          { service: 'core', event: `${event}_RECOVERED` },
        ]);
      });
    });

    it('[C2-L2] says so again every 5 minutes: 11 minutes of failures are three lines, not one and not one for each tick', async () => {
      vi.useFakeTimers();
      try {
        await withSecurityJobs(async (event, tick, lines) => {
          const everyMs = 5_000;
          for (let ms = 0; ms <= 11 * 60_000; ms += everyMs) {
            await tick(new Error('db down'));
            vi.advanceTimersByTime(everyMs);
          }
          expect(lines.map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(
            Array.from({ length: 3 }, () => `${event}_FAILED`),
          );
          await tick();
          await tick(new Error('db down'));
          expect(lines, 'a failure after a recovery is a new one').toHaveLength(5);
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('the job table of the sweep is exactly SWEEP_JOB_NAMES (the table is `satisfies SweepJobTable`: a job added or dropped without the list fails to compile)', () => {
    const source = read('bootstrap.ts');
    const table = source.slice(
      source.indexOf('const sweepJobs = {'),
      source.indexOf('} satisfies SweepJobTable'),
    );
    const keys = [...table.matchAll(/^ {4}([a-zA-Z]+): (?:async )?\(\) =>/gm)].map((match) => match[1]);
    expect(keys).toEqual([...SWEEP_JOB_NAMES]);
    expect(new Set(SWEEP_JOB_NAMES).size).toBe(SWEEP_JOB_NAMES.length);
  });

  it('both ops-api entries start the jobs that openOpsApi returns, and the composition starts no timer of its own', () => {
    expect(read('ops-server-prod.ts')).toContain('jobs: runtime.jobs');
    expect(read('ops-server.ts')).toContain('startBackgroundJobs(runtime.jobs, log)');
    expect(read('ops-server.ts')).toContain('stopJobsThenClose(schedule, () => runtime.close(), log)');
    const composition = read('composition/ops-api.ts');
    expect(composition).not.toMatch(/\.start\(|setInterval/);
    expect(composition).toMatch(/name: 'admin-challenge-purge'/);
    // it pages "a compromised ops-api": since 0045 the core's sweep runs it, never the process it is about
    expect(composition).not.toMatch(/curator-rejection-watch|CuratorRejectionWatch/);
    expect(SWEEP_JOB_NAMES).toContain('curatorRejections');
    expect(SWEEP_JOB_NAMES).toContain('curatorDown');
  });
});
