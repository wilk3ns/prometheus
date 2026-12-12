import type { CloseReason } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import type { TimerHandler, TimerKind } from '../../apps/index.js';
import { requestClose } from './close-requests.js';
import type { ObligationWriter } from '../infra/obligation-store.js';
import { VEST_HOLD_MARKER, type PostPaymentStore, type ScenarioAStore } from '../app/ports.js';

/**
 * WF-21 dispatch table of the commerce timers (ENG-T4 §5). `COMMERCE_DRIVE` is never listed here: the settlement
 * driver owns it (flat lease, no `markFired`, no dead-lettering). Each handler only ENQUEUES or runs one idempotent
 * commit; closing an order is always the `CLOSE_ORDER` obligation, so the window timer, the link expiry, a cart edit
 * and a `payment_intent.canceled` webhook all converge on the same row (`close:${orderId}`).
 */
export interface CommerceTimerDeps {
  readonly db: Database;
  readonly writer: ObligationWriter;
  readonly post: Pick<PostPaymentStore, 'vest' | 'expireCreditRoot'>;
  readonly scenarios: Pick<ScenarioAStore, 'autoResolve'>;
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  readonly log: (event: Record<string, unknown>) => void;
}

export function commerceTimerHandlers(deps: CommerceTimerDeps): Partial<Record<TimerKind, TimerHandler>> {
  const close = async (orderId: string, reason: CloseReason): Promise<void> => {
    const id = await runTx(deps.db, 'DEFAULT', (trx) => requestClose(trx, deps.writer, orderId, reason));
    if (id !== undefined) await deps.kick([id]);
  };
  return {
    ORDER_PAYMENT_WINDOW: (t) => close(t.targetId, 'WINDOW_EXPIRED'),
    PARENT_LINK_EXPIRY: async (t) => {
      const link = await deps.db
        .selectFrom('commerce.parent_pay_link')
        .select(['order_id', 'status'])
        .where('id', '=', t.targetId)
        .executeTakeFirst();
      if (link?.status === 'ACTIVE') await close(link.order_id, 'LINK_EXPIRED');
    },
    REWARD_VEST_72H: async (t) => {
      const stalledSince = t.payload[VEST_HOLD_MARKER];
      await deps.post.vest(t.targetId, t.payload['target'] === 'CAC_PAYOUT' ? 'CAC_PAYOUT' : 'CREDIT', {
        rearm: typeof t.payload['rearm'] === 'number' ? t.payload['rearm'] : 0,
        stalledSinceS: typeof stalledSince === 'number' ? stalledSince : null,
        alerted: { d14: t.payload['a14'] === true, d30: t.payload['a30'] === true },
        atMs: t.runAt.getTime(),
      });
    },
    CREDIT_EXPIRY: async (t) => {
      await deps.post.expireCreditRoot(t.targetId);
    },
    SCENARIO_A_AUTO_RESOLVE_14D: async (t) => {
      await deps.scenarios.autoResolve(
        t.targetId,
        typeof t.payload['rearm'] === 'number' ? t.payload['rearm'] : 0,
      );
    },
    DISPUTE_REVIEW_20H: (t) => {
      deps.log({
        event: 'DISPUTE_REVIEW_DUE',
        severity: 'P1',
        orderId: t.targetId,
        disputeId: t.payload['dispute_id'] ?? null,
      });
      return Promise.resolve();
    },
  };
}
