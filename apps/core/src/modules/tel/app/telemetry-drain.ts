import type { RateLimitPort, StreamPort } from '@prometheus/infra-ports';
import { TELEMETRY_STREAM, type TelemetryRecord } from '../domain/rules.js';
import type { TelemetrySink } from './ports.js';

export const DRAIN_BATCH = 500;
/** The drain runs every 3 seconds; the claim outlives one tick so two replicas rarely drain the same entries (the insert is idempotent anyway). */
export const DRAIN_INTERVAL_MS = 3_000;

export interface TelemetryDrainDeps {
  readonly stream: StreamPort;
  readonly sink: TelemetrySink;
  readonly rateLimit: RateLimitPort;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * Moves `telemetry:ingest` into the database as `telemetry_writer` (ENG-T6 5.2, 3 s drain). At-least-once: entries are removed only after the
 * insert committed, and the insert is `ON CONFLICT DO NOTHING` on the ids, so a crash between the two re-writes the same rows to no effect. An entry
 * that cannot be parsed is removed and counted (it can never be written, and must not block the entries behind it).
 */
export class TelemetryDrain {
  constructor(private readonly d: TelemetryDrainDeps) {}

  /** One drain pass; returns how many records were written. */
  async drainOnce(): Promise<{ readonly written: number; readonly dropped: number }> {
    if (!(await this.d.rateLimit.startCooldown('telemetry:drain', DRAIN_INTERVAL_MS - 500)))
      return { written: 0, dropped: 0 };
    let written = 0;
    let dropped = 0;
    for (;;) {
      const entries = await this.d.stream.readOldest(TELEMETRY_STREAM, DRAIN_BATCH);
      if (entries.length === 0) break;
      const records: TelemetryRecord[] = [];
      for (const entry of entries) {
        try {
          records.push(JSON.parse(entry.fields['p'] ?? '') as TelemetryRecord);
        } catch {
          dropped += 1;
        }
      }
      const outcome = records.length > 0 ? await this.d.sink.write(records) : { rejected: 0 };
      dropped += outcome.rejected;
      await this.d.stream.remove(
        TELEMETRY_STREAM,
        entries.map((e) => e.id),
      );
      written += records.length - outcome.rejected;
      if (entries.length < DRAIN_BATCH) break;
    }
    if (dropped > 0) this.d.log({ event: 'TELEMETRY_DRAIN_UNPARSEABLE', severity: 'P3', dropped });
    return { written, dropped };
  }
}
