import type { CoreConfig } from '@prometheus/config';
import type { CoreRuntime } from '../bootstrap.js';
import type { BackgroundJob } from '@prometheus/serve';
import { OPS_LOCK_WATCHDOG_INTERVAL_MS, STEP_UP_VERIFY_INTERVAL_MS } from '../modules/ops/index.js';
import { WATCH_JOB_DEADLINE_MS, withDeadline } from './watch-deadline.js';

/**
 * The recurring jobs of the core process (one schedule for the dev entry and the production entry): the 60 s sweep (voice reconcile / re-drive, TTL and tombstone purges, WF-21 due timers,
 * WF-15, the ops alert sweep), the e-mail outbox dispatcher, the telemetry stream drain, and the two of T8 P13b: the check of submitted step-ups (without it no step-up action of the back office works) and
 * the ops lock watchdog. The last two are the watch jobs: they have no setting (an operator must not be able to turn them off by an environment variable) and a run that takes longer than
 * {@link WATCH_JOB_DEADLINE_MS} is a failure. Each job logs its own failure under the event name the alerts already match.
 */
export function coreJobs(
  runtime: Pick<CoreRuntime, 'sweep' | 'msg' | 'telemetry' | 'securityWatch'>,
  config: Pick<CoreConfig, 'sweepIntervalMs' | 'outboxIntervalMs' | 'telemetryDrainIntervalMs'>,
): readonly BackgroundJob[] {
  return [
    {
      name: 'sweep',
      intervalMs: config.sweepIntervalMs,
      run: async () => {
        const report = await runtime.sweep();
        console.log(JSON.stringify({ service: 'core', event: 'SWEEP', ...report }));
      },
      onError: failed('SWEEP_FAILED'),
    },
    {
      name: 'outbox',
      intervalMs: config.outboxIntervalMs,
      run: () => runtime.msg.dispatcher.runOnce(),
      onError: failed('OUTBOX_DISPATCH_FAILED'),
    },
    {
      name: 'telemetry-drain',
      intervalMs: config.telemetryDrainIntervalMs,
      run: () => runtime.telemetry.drain.drainOnce(),
      onError: failed('TELEMETRY_DRAIN_FAILED', 'P3'),
    },
    watchJob('STEP_UP_VERIFY', {
      name: 'step-up-verify',
      intervalMs: STEP_UP_VERIFY_INTERVAL_MS,
      run: () => runtime.securityWatch.stepUps.run(),
    }),
    watchJob('OPS_LOCK_WATCHDOG', {
      name: 'ops-lock-watchdog',
      intervalMs: OPS_LOCK_WATCHDOG_INTERVAL_MS,
      run: () => runtime.securityWatch.opsLocks.run(),
    }),
  ];
}

const failed =
  (event: string, severity?: string) =>
  (error: unknown): void =>
    console.error(
      JSON.stringify({
        service: 'core',
        event,
        ...(severity === undefined ? {} : { severity }),
        error: nameOf(error),
      }),
    );
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : 'unknown');

/** A job of the security watch: every run has a deadline, and its failures are logged on change. */
const watchJob = (event: string, job: Omit<BackgroundJob, 'onError'>): BackgroundJob =>
  loggedOnChange(event, { ...job, run: withDeadline(() => job.run(), WATCH_JOB_DEADLINE_MS) });

/** How long a job of {@link loggedOnChange} that keeps failing stays silent after a line. */
const STILL_FAILING_MS = 5 * 60_000;

/** A job too frequent to log every failure: `<event>_FAILED` (P1) when it starts failing or fails differently, again every 5 minutes while it fails, `<event>_RECOVERED` when it works again. */
function loggedOnChange(event: string, job: Omit<BackgroundJob, 'onError'>): BackgroundJob {
  const log = failed(`${event}_FAILED`, 'P1');
  let failing: { readonly name: string; readonly loggedAtMs: number } | undefined;
  return {
    ...job,
    run: async () => {
      const result = await job.run();
      if (failing !== undefined)
        console.log(JSON.stringify({ service: 'core', event: `${event}_RECOVERED` }));
      failing = undefined;
      return result;
    },
    onError: (error) => {
      const name = nameOf(error);
      const nowMs = performance.now();
      if (failing?.name === name && nowMs - failing.loggedAtMs < STILL_FAILING_MS) return;
      failing = { name, loggedAtMs: nowMs };
      log(error);
    },
  };
}

/**
 * The line a core entry logs once at boot: how many sweep jobs the process runs. A skipped job is just absent from the report, so only a count that the self-host smoke compares with
 * `SWEEP_JOB_NAMES` shows that a process runs the whole sweep (WF-15, the breakers, among them).
 */
export function logSweepJobsRegistered(runtime: Pick<CoreRuntime, 'sweepJobs'>): void {
  console.log(
    JSON.stringify({
      service: 'core',
      event: 'SWEEP_JOBS_REGISTERED',
      count: Object.keys(runtime.sweepJobs).length,
    }),
  );
}
