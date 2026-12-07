import type { Incident, IncidentSinkPort } from '../app/ports.js';

/**
 * M-0 incident sink: ONE structured P1 line per `dedupeKey` per process (a periodic sweep that finds the same problem again must not
 * page again). The ticket adapter of M-A1 makes "one open incident per key" durable (INSERT ... ON CONFLICT on the open-dedupe index).
 */
export class LogIncidentSink implements IncidentSinkPort {
  private readonly seen = new Set<string>();

  constructor(private readonly log: (event: Record<string, unknown>) => void) {}

  raise(incident: Incident): Promise<void> {
    if (this.seen.has(incident.dedupeKey)) return Promise.resolve();
    this.seen.add(incident.dedupeKey);
    this.log({
      event: 'INCIDENT_RAISED',
      severity: incident.priority,
      category: incident.category,
      dedupeKey: incident.dedupeKey,
      ...incident.summary,
    });
    return Promise.resolve();
  }
}
