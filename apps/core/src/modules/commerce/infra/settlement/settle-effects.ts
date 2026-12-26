import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import { customerRepaid, type Resolution } from '../../domain/resolution.js';
import type { Trx } from '../commerce-runner.js';
import type { ObligationWriter } from '../obligation-store.js';
import { releaseCreditsAfterRefundIn } from '../settlement-store.js';

/** Gives a repaid FAILED order's reserved credits back: the CLI (`ops_admin`) calls the app_core function, the ops-api its definer. */
export type ReleaseCredits = (
  trx: Trx,
  input: { readonly obligationId: string; readonly orderId: string },
) => Promise<void>;

/** The CLI's way: `commerce.credit_release_after_refund` and the expiry timers of what became AVAILABLE. */
export const releaseCreditsAsOpsAdmin =
  (ids: IdGen): ReleaseCredits =>
  (trx, { orderId }) =>
    releaseCreditsAfterRefundIn(trx, ids, orderId);

/**
 * What a SETTLE does after the obligation row is SUCCEEDED (ENG-T4 section 4.4, R-3): the drive timer is closed, and for a repaid FAILED order the credits it
 * reserved come back and the customer is told. ONE function for the two ways a SETTLE runs (the `ops:resolve-obligation` CLI as `ops_admin`, the admin route as
 * `ops_api_server`), so the effects cannot drift; only the way the mail row is enqueued differs and is handed in. The caller holds L0, L1 and L2.
 */
export async function settleEffectsIn(
  trx: Trx,
  d: { readonly ids: IdGen; readonly writer: ObligationWriter; readonly releaseCredits: ReleaseCredits },
  snap: {
    readonly id: string;
    readonly kind: string;
    readonly orderId: string | null;
    readonly paymentIntentId: string | null;
  },
  order:
    { readonly status: string; readonly pi: string | null; readonly applicantId: string | null } | undefined,
  resolution: Resolution,
  enqueueFailedRefundMail: (
    trx: Trx,
  ) => Promise<{ readonly obligationId: string; readonly inserted: boolean } | undefined>,
): Promise<boolean> {
  await sql`UPDATE apps.due_timer SET fired_at = now()
             WHERE dedupe_key = ${`drive:${snap.id}`} AND fired_at IS NULL`.execute(trx);
  const release =
    snap.kind === 'FULL_REFUND' &&
    snap.orderId !== null &&
    order?.status === 'FAILED' &&
    order.pi === snap.paymentIntentId &&
    customerRepaid(resolution);
  if (!release || snap.orderId === null) return false;
  await d.releaseCredits(trx, { obligationId: snap.id, orderId: snap.orderId });
  if (order?.applicantId !== null && order?.applicantId !== undefined) {
    const mail = await enqueueFailedRefundMail(trx);
    if (mail?.inserted === true) await d.writer.armIn(trx, mail.obligationId, 0);
  }
  return true;
}
