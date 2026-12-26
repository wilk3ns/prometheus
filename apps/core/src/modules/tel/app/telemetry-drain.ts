import type { StreamPort } from '@prometheus/infra-ports';
import type { JobClaimPort } from '../../ops/index.js';
import { TELEMETRY_STREAM, type TelemetryRecord } from '../domain/rules.js';
import { parseTelemetryRecord } from '../domain/record-schema.js';
import type { TelemetrySink } from './ports.js';

export const DRAIN_BATCH = 500;
/** The drain runs every 3 seconds; the claim outlives one tick so two replicas rarely drain the same entries (the insert is idempotent anyway). */
export const DRAIN_INTERVAL_MS = 3_000;
/** A stream entry older than this means the drain is behind or stopped (P2): the entries are an applicant's behaviour waiting to be stored. */
export const DRAIN_LAG_ALERT_MS = 60_000;
/** The lag P2 is raised once per this long (the drain ticks every 3 s: a stuck drain would otherwise log 20 times a minute). */
export const DRAIN_LAG_ALERT_REPEAT_MS = 5 * 60_000;

export interface TelemetryDrainDeps {
  readonly stream: StreamPort;
  readonly sink: TelemetrySink;
  readonly claims: JobClaimPort;
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}

/** The creation time of a stream entry: its id is `<milliseconds>-<sequence>`. */
function entryAgeMs(id: string, now: Date): number | undefined {
  const ms = Number(id.split('-')[0]);
  return Number.isFinite(ms) ? now.getTime() - ms : undefined;
}

/**
 * Moves `telemetry:ingest` into the database as `telemetry_writer` (ENG-T6 5.2, 3 s drain). At-least-once: entries are removed only after the
 * insert committed, and the insert is `ON CONFLICT DO NOTHING` on the ids, so a crash between the two re-writes the same rows to no effect.
 *
 * The stream is a queue, not a source of truth, so every entry is judged before it is stored: one that is not a valid record is removed and counted
 * as dropped (it can never be written and must not block the entries behind it), and one that names an applicant who no longer exists is dropped
 * too (the account was erased while the entry waited: storing it would resurrect the applicant's linkable behaviour, U-2). That last judgement is
 * the SINK's, made inside its write transaction under a key-share lock on the applicant rows (`tel.fn_lock_live_applicants`), never a read here.
 */
export class TelemetryDrain {
  constructor(private readonly d: TelemetryDrainDeps) {}

  /** One drain pass; returns how many records were written. */
  async drainOnce(): Promise<{ readonly written: number; readonly dropped: number }> {
    if (!(await this.d.claims.claim('telemetry:drain', DRAIN_INTERVAL_MS - 500)))
      return { written: 0, dropped: 0 };
    let written = 0;
    let dropped = 0;
    for (;;) {
      const entries = await this.d.stream.readOldest(TELEMETRY_STREAM, DRAIN_BATCH);
      if (entries.length === 0) break;
      await this.alertOnLag(entries[0]?.id);
      const parsed: TelemetryRecord[] = [];
      for (const entry of entries) {
        const record = parseTelemetryRecord(entry.fields['p']);
        if (record === undefined) dropped += 1;
        else parsed.push(record);
      }
      const outcome = parsed.length > 0 ? await this.d.sink.write(parsed) : { rejected: 0, erased: 0 };
      dropped += outcome.rejected + outcome.erased;
      await this.d.stream.remove(
        TELEMETRY_STREAM,
        entries.map((e) => e.id),
      );
      written += parsed.length - outcome.rejected - outcome.erased;
      if (entries.length < DRAIN_BATCH) break;
    }
    if (dropped > 0) this.d.log({ event: 'TELEMETRY_DRAIN_DROPPED', severity: 'P3', dropped });
    return { written, dropped };
  }

  private async alertOnLag(oldestId: string | undefined): Promise<void> {
    const age = oldestId === undefined ? undefined : entryAgeMs(oldestId, this.d.now());
    if (
      age !== undefined &&
      age > DRAIN_LAG_ALERT_MS &&
      (await this.d.claims.claim('telemetry:drain-lag-alert', DRAIN_LAG_ALERT_REPEAT_MS))
    )
      this.d.log({
        event: 'TELEMETRY_DRAIN_LAG',
        severity: 'P2',
        oldestEntryAgeSeconds: Math.round(age / 1000),
      });
  }
}
