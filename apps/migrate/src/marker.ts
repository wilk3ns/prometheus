import type { SqlSession } from '@prometheus/db';
import { MigrateRefusal } from './errors.js';

/** The compose project of the throwaway smoke run: the one place a rehearsal may start over an order that carries `paid_at` (a smoke order is test data by construction). */
export const SMOKE_PROJECT = 'prometheus-selfhost-smoke';

export interface MarkerFacts {
  readonly markerSet: boolean;
  readonly hasPaidOrder: boolean;
  readonly project: string | undefined;
}

/**
 * N-4 (conditions P5): `migrate` refuses to set the rehearsal marker while any order has `paid_at` and the marker is false: that database holds, or may hold, a real customer's payment, and
 * a rehearsal must never start over it (`REHEARSAL_ON_LIVE_DATA`). With the marker already true the database is a rehearsal database and setting it again is a no-op. The smoke project is the one exception.
 */
export function assertMayEnterRehearsal(facts: MarkerFacts): void {
  if (facts.markerSet || facts.project === SMOKE_PROJECT) return;
  if (facts.hasPaidOrder)
    throw new MigrateRefusal(
      'REHEARSAL_ON_LIVE_DATA',
      'VENDOR_MODE=rehearsal over a database with a paid order and no rehearsal marker (use a new project, or purge this one)',
    );
}

/** Reads the facts, applies {@link assertMayEnterRehearsal}, then sets the marker (never back: the trigger of migration 0034 forbids true to false). Runs as the database administrator. */
export async function setRehearsalMarker(client: SqlSession, project: string | undefined): Promise<void> {
  const marker = await client.query<{ rehearsal_ever: boolean }>(
    'SELECT rehearsal_ever FROM ops.deployment_marker WHERE singleton',
  );
  if (marker.rows[0] === undefined)
    throw new Error('ops.deployment_marker has no row: the migrations are not applied');
  const orders = await client.query<{ paid: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM commerce."order" WHERE paid_at IS NOT NULL) AS paid`,
  );
  assertMayEnterRehearsal({
    markerSet: marker.rows[0].rehearsal_ever,
    hasPaidOrder: orders.rows[0]?.paid ?? false,
    project,
  });
  await client.query(
    `UPDATE ops.deployment_marker SET rehearsal_ever = true, first_rehearsal_at = COALESCE(first_rehearsal_at, now()) WHERE singleton`,
  );
}
