import type { SqlSession } from '@prometheus/db';
import { MigrateRefusal } from './errors.js';

/** The compose project of the throwaway smoke run: the one place a rehearsal may start over an order that carries `paid_at` (a smoke order is test data by construction). */
export const SMOKE_PROJECT = 'prometheus-selfhost-smoke';

/**
 * R1 early read M-7 (widens N-4): the tables where a student's own data lives. A row in any of them, with the marker false, is a database a real person may have used: an applicant, a session,
 * a consent record, a OTP challenge, an idempotency record, an OIDC nonce, or anything in the vault (documents, previews, CDR output, essay reviews, handover exports, metered calls, the erasure queue).
 * No migration seeds a row in any of them (0001-0036 insert into `vault.blob_erasure_queue` and `identity.privileged_op_guard` only inside triggers and functions), so "any row" is "a non-seed row".
 * `identity.privileged_op_guard` is left out: it holds in-transaction guard rows, not student data. Fixed names, never input.
 */
export const STUDENT_DATA_TABLES = [
  'identity.applicant',
  'identity.auth_session',
  'identity.consent_record',
  'identity.email_otp_challenge',
  'identity.idempotency_record',
  'identity.oidc_nonce',
  'vault.blob_erasure_queue',
  'vault.cdr_output',
  'vault.cdr_preview',
  'vault.document',
  'vault.essay_review',
  'vault.handover_export',
  'vault.metered_call',
] as const;

export interface MarkerFacts {
  readonly markerSet: boolean;
  readonly hasPaidOrder: boolean;
  /** The members of {@link STUDENT_DATA_TABLES} that hold at least one row. */
  readonly populatedTables: readonly string[];
  readonly project: string | undefined;
}

/**
 * N-4 (conditions P5, widened by R1 M-7): `migrate` refuses to set the rehearsal marker while any order has `paid_at`, or any table of {@link STUDENT_DATA_TABLES} holds a row, and the marker is false:
 * that database holds, or may hold, a real customer's payment or a real student's identity, consent or documents, and a rehearsal must never start over it (`REHEARSAL_ON_LIVE_DATA`). With the marker already true the database is a rehearsal database and setting it again is a no-op. The smoke project is the one exception.
 */
export function assertMayEnterRehearsal(facts: MarkerFacts): void {
  if (facts.markerSet || facts.project === SMOKE_PROJECT) return;
  const found = [...(facts.hasPaidOrder ? ['commerce.order (paid_at)'] : []), ...facts.populatedTables];
  if (found.length > 0)
    throw new MigrateRefusal(
      'REHEARSAL_ON_LIVE_DATA',
      `VENDOR_MODE=rehearsal over a database with data and no rehearsal marker: ${found.join(', ')} (use a new project, or purge this one)`,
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
  const populatedTables: string[] = [];
  for (const table of STUDENT_DATA_TABLES) {
    const row = await client.query<{ populated: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${table}) AS populated`,
    );
    if (row.rows[0]?.populated === true) populatedTables.push(table);
  }
  assertMayEnterRehearsal({
    markerSet: marker.rows[0].rehearsal_ever,
    hasPaidOrder: orders.rows[0]?.paid ?? false,
    populatedTables,
    project,
  });
  await client.query(
    `UPDATE ops.deployment_marker SET rehearsal_ever = true, first_rehearsal_at = COALESCE(first_rehearsal_at, now()) WHERE singleton`,
  );
}
