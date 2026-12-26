import { toKysely, type Database, type TxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import {
  AUTO_RESOLVABLE_CATEGORIES,
  type Incident,
  type IncidentKey,
  type IncidentOncePort,
  type IncidentSinkPort,
} from '../app/incident.js';

/**
 * The production incident sink: `ops.raise_ticket` (SECURITY DEFINER, EXECUTE granted to app_core) inserts one OPEN ticket per
 * `dedupeKey` (and one more when the ops-api raised the same key, 0045) and rolls the digest counter on a repeat (INSERT ... ON CONFLICT on the open-dedupe index), so a periodic sweep that
 * finds the same problem again pages once. Priority mapping (TC-20 M-12): P0, P1 and P2 are tickets; a P3 category (none exists yet) would be a log line only.
 */
export class TicketIncidentSink implements IncidentSinkPort, IncidentOncePort {
  constructor(
    private readonly db: Database,
    private readonly ids: IdGen,
  ) {}

  /** ONE statement builder for both entry points (TC-25 R-2): the standalone and the in-transaction raise cannot drift apart. */
  private statement(incident: Incident) {
    return sql`SELECT ops.raise_ticket(${this.ids.next()}::uuid, ${incident.priority}, ${incident.category}, ${incident.dedupeKey},
        ${'applicantId' in incident ? incident.applicantId : null}::uuid, NULL::uuid, NULL::text, NULL::timestamptz,
        ${JSON.stringify(incident.summary)}::jsonb, ${AUTO_RESOLVABLE_CATEGORIES.has(incident.category)})`;
  }

  async raise(incident: Incident): Promise<void> {
    await this.statement(incident).execute(this.db);
  }

  async raiseOnce(incident: Incident): Promise<void> {
    await sql`SELECT ops.raise_ticket_once(${this.ids.next()}::uuid, ${incident.priority}, ${incident.category}, ${incident.dedupeKey}, ${JSON.stringify(incident.summary)}::jsonb)`.execute(
      this.db,
    );
  }

  async raiseIn(tx: TxScope, incident: Incident): Promise<void> {
    await this.statement(incident).execute(toKysely(tx));
  }

  /** ONE statement for both closers, like {@link statement} for the raisers. */
  private resolution(dedupeKey: IncidentKey, reason: string) {
    return sql<{ n: number }>`SELECT ops.ticket_auto_resolve(${dedupeKey}, ${reason}) AS n`;
  }

  async resolveIn(tx: TxScope, dedupeKey: IncidentKey, reason: string): Promise<number> {
    return (await this.resolution(dedupeKey, reason).execute(toKysely(tx))).rows[0]?.n ?? 0;
  }

  async resolve(dedupeKey: IncidentKey, reason: string): Promise<number> {
    return (await this.resolution(dedupeKey, reason).execute(this.db)).rows[0]?.n ?? 0;
  }
}
