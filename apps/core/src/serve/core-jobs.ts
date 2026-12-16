import type { CoreConfig } from '@prometheus/config';
import type { CoreRuntime } from '../bootstrap.js';
import type { BackgroundJob } from '@prometheus/serve';

/**
 * The recurring jobs of the core process (one schedule for the dev entry and the production entry): the 60 s sweep (voice reconcile / re-drive, TTL and tombstone purges, WF-21 due timers,
 * WF-15, the ops alert sweep), the e-mail outbox dispatcher and the telemetry stream drain. Each logs its own failure under the event name the alerts already match.
 */
export function coreJobs(
  runtime: Pick<CoreRuntime, 'sweep' | 'msg' | 'telemetry'>,
  config: Pick<CoreConfig, 'sweepIntervalMs' | 'outboxIntervalMs' | 'telemetryDrainIntervalMs'>,
): readonly BackgroundJob[] {
  const failed =
    (event: string, severity?: string) =>
    (error: unknown): void =>
      console.error(
        JSON.stringify({
          service: 'core',
          event,
          ...(severity === undefined ? {} : { severity }),
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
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
  ];
}
