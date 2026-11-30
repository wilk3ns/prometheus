import type { TimerHandler, TimerKind } from '../../apps/index.js';
import type { PaymentLifecycle } from './payment-lifecycle.js';
import type { CommerceWorkflowsPort } from './ports.js';

/**
 * WF-21 dispatch table of the commerce timers (ENG-T4 §5): ORDER_PAYMENT_WINDOW -> closeUnpaidOrder,
 * PARENT_LINK_EXPIRY -> WF-18, REWARD_VEST_72H -> WF-09, CREDIT_EXPIRY -> credit_transition(EXPIRED),
 * DISPUTE_REVIEW_20H -> P1 review reminder (the ops review UI is T7). Each handler is idempotent (durable workflows
 * under deterministic ids, or an idempotent commit) and trusts the timer: firing IS the deadline.
 */
export function commerceTimerHandlers(
  workflows: CommerceWorkflowsPort,
  lifecycle: PaymentLifecycle,
): Partial<Record<TimerKind, TimerHandler>> {
  return {
    ORDER_PAYMENT_WINDOW: async (t) => {
      await workflows.closeUnpaidOrder(t.targetId, 'WINDOW_EXPIRED');
    },
    PARENT_LINK_EXPIRY: async (t) => {
      await workflows.linkExpiry(t.targetId);
    },
    REWARD_VEST_72H: async (t) => {
      await workflows.vest(t.targetId, t.payload['target'] === 'CAC_PAYOUT' ? 'CAC_PAYOUT' : 'CREDIT');
    },
    CREDIT_EXPIRY: async (t) => {
      await lifecycle.expireCreditRoot(t.targetId);
    },
    DISPUTE_REVIEW_20H: (t) => {
      lifecycle.alert('DISPUTE_REVIEW_DUE', 'P1', {
        orderId: t.targetId,
        disputeId: t.payload['dispute_id'] ?? null,
      });
      return Promise.resolve();
    },
  };
}
