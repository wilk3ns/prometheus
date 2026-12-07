import type { IncidentSinkPort } from '../app/ports.js';

/** M-0 incident sink: one structured P1 line per raise (the ticket adapter of M-A1 de-duplicates by `dedupeKey`). */
export class LogIncidentSink implements IncidentSinkPort {
  constructor(private readonly log: (event: Record<string, unknown>) => void) {}

  raise(incident: Parameters<IncidentSinkPort['raise']>[0]): Promise<void> {
    this.log({
      event: 'INCIDENT_RAISED',
      severity: incident.priority,
      category: incident.category,
      dedupeKey: incident.dedupeKey,
      requirementCode: incident.summary.requirementCode,
    });
    return Promise.resolve();
  }
}
