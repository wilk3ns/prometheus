import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { REFUSAL_SPIKE_THRESHOLD, REFUSAL_WINDOW_MS, RefusalWindow } from '../domain/refusal-window.js';
import type { SecurityEvent, SecurityEventSink } from '../domain/security-event.js';

/** The event kinds that are counted: each is a refusal or a disagreement the admin plane never expects in volume. */
export const COUNTED_EVENT_KINDS = [
  'RAW_EXPORT_REFUSED',
  'STEP_UP_DB_TS_DISAGREE',
  'LOGIN_REFUSED',
  'BREAK_GLASS_ART9_DENIED',
] as const;
export type CountedEventKind = (typeof COUNTED_EVENT_KINDS)[number];

const isCounted = (kind: SecurityEvent['kind']): kind is CountedEventKind =>
  (COUNTED_EVENT_KINDS as readonly string[]).includes(kind);

/**
 * Decorates the security-event sink with the A-9 / L-5 counters: every counted event is forwarded unchanged (the structured log line is the metric a collector
 * reads), counted per kind in a ten-minute window, and the event that makes a kind exceed 20 raises ONE P2 `ADMIN_REFUSAL_SPIKE` (the open-ticket dedupe key makes
 * replicas page once). The ticket carries the kind, the count and the window: no address, no reason, no admin.
 */
export class RefusalCounters implements SecurityEventSink {
  private readonly windows = new Map<CountedEventKind, RefusalWindow>();

  constructor(
    private readonly inner: SecurityEventSink,
    private readonly incidents: IncidentSinkPort,
    private readonly now: () => number,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  record(event: SecurityEvent): void {
    this.inner.record(event);
    if (!isCounted(event.kind)) return;
    let window = this.windows.get(event.kind);
    if (window === undefined) {
      window = new RefusalWindow();
      this.windows.set(event.kind, window);
    }
    if (!window.record(this.now())) return;
    const kind = event.kind;
    this.incidents
      .raise({
        priority: 'P2',
        category: 'ADMIN_REFUSAL_SPIKE',
        dedupeKey: incidentKey('admin-refusal-spike', kind),
        summary: {
          eventKind: kind,
          count: REFUSAL_SPIKE_THRESHOLD + 1,
          windowMinutes: REFUSAL_WINDOW_MS / 60_000,
        },
      })
      .catch((error: unknown) =>
        this.log({
          event: 'ADMIN_REFUSAL_SPIKE_TICKET_FAILED',
          severity: 'P1',
          kind,
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
  }

  /** What each counted kind stands at inside its window (for a metrics endpoint or a test). */
  snapshot(): Readonly<Record<CountedEventKind, number>> {
    const now = this.now();
    const read = (k: CountedEventKind): number => this.windows.get(k)?.count(now) ?? 0;
    return {
      RAW_EXPORT_REFUSED: read('RAW_EXPORT_REFUSED'),
      STEP_UP_DB_TS_DISAGREE: read('STEP_UP_DB_TS_DISAGREE'),
      LOGIN_REFUSED: read('LOGIN_REFUSED'),
      BREAK_GLASS_ART9_DENIED: read('BREAK_GLASS_ART9_DENIED'),
    };
  }
}
