import type { Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import type { Incident, IncidentSinkPort } from '../app/incident.js';

/**
 * The production incident sink: `ops.raise_ticket` (SECURITY DEFINER, EXECUTE granted to app_core) inserts one OPEN ticket per
 * `dedupeKey` and rolls the digest counter on a repeat (INSERT ... ON CONFLICT on the open-dedupe index), so a periodic sweep that
 * finds the same problem again pages once. Priority mapping (TC-20 M-12): P0, P1 and P2 are tickets; a P3 category (none exists yet) would be a log line only.
 */
export class TicketIncidentSink implements IncidentSinkPort {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {}

  async raise(incident: Incident): Promise<void> {
    await sql`SELECT ops.raise_ticket(${this.ids.next()}::uuid, ${incident.priority}, ${incident.category}, ${incident.dedupeKey},
        NULL::uuid, NULL::uuid, NULL::text, NULL::timestamptz, ${JSON.stringify(incident.summary)}::jsonb, false)`.execute(
      this.db,
    );
  }
}
