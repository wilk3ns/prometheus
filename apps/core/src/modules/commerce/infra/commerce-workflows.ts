import { DBOS } from '@dbos-inc/dbos-sdk';
import type { CloseReason, ScenarioAChoice } from '@prometheus/contracts';
import type { PaymentLifecycle } from '../app/payment-lifecycle.js';
import type { CloseOutcome, CommerceWorkflowsPort } from '../app/ports.js';

/**
 * Durable commerce workflows on DBOS `dbos_core` (ENG-T4 §4.3). Deterministic workflow ids ARE the idempotency keys
 * and single-flight locks: a replayed webhook / timer joins the same run. Every vendor call and every commit is a
 * checkpointed step; inputs / outputs are opaque ids, statuses and decimal strings (no applicant data, no bigint).
 * Must be registered before `launchCoreDurable`.
 */
const VENDOR_RETRY = { retriesAllowed: true, maxAttempts: 4, intervalSeconds: 1, backoffRate: 2 } as const;
const MAIL_RETRY = { retriesAllowed: true, maxAttempts: 5, intervalSeconds: 2, backoffRate: 2 } as const;

export const orderPaidWorkflowId = (intentId: string): string => `order-paid:${intentId}`;

export function registerCommerceWorkflows(steps: PaymentLifecycle): CommerceWorkflowsPort {
  const paid = DBOS.registerWorkflow(
    async (intentId: string): Promise<string> => {
      const verdict = await DBOS.runStep(() => steps.verifyPaid(intentId), {
        name: 'verify-payment-facts',
        ...VENDOR_RETRY,
      });
      switch (verdict.kind) {
        case 'NOT_SUCCEEDED':
          return 'NOT_SUCCEEDED';
        case 'UNKNOWN_ORDER':
          await DBOS.runStep(
            () =>
              Promise.resolve(steps.alert('PAYMENT_MISMATCH', 'P0', { intentId, reason: 'UNKNOWN_ORDER' })),
            { name: 'alert' },
          );
          return 'UNKNOWN_ORDER';
        case 'MISMATCH':
          await DBOS.runStep(() => steps.markFailed(verdict.orderId), { name: 'mark-failed' });
          await DBOS.runStep(
            () =>
              Promise.resolve(steps.alert('PAYMENT_MISMATCH', 'P0', { intentId, orderId: verdict.orderId })),
            { name: 'alert' },
          );
          return 'FAILED';
        case 'EU_RESIDENCY':
          await DBOS.runStep(() => steps.markFailed(verdict.orderId), { name: 'mark-failed' });
          await DBOS.runStep(() => steps.refund(intentId, `eu-residency-refund:${intentId}`), {
            name: 'refund',
            ...VENDOR_RETRY,
          });
          await DBOS.runStep(
            () =>
              Promise.resolve(
                steps.alert('EU_RESIDENCY_NOT_SUPPORTED', 'P1', { intentId, orderId: verdict.orderId }),
              ),
            { name: 'alert' },
          );
          return 'FAILED';
        case 'OK':
          break;
      }
      const orderId = verdict.orderId;
      const commit = await DBOS.runStep(() => steps.commitPaid(orderId, intentId), { name: 'commit-paid' });
      switch (commit.kind) {
        case 'LATE_SUCCESS_UNFUNDED':
          await DBOS.runStep(() => steps.markFailed(orderId), { name: 'mark-failed' });
          await DBOS.runStep(() => steps.refund(intentId, `late-success-refund:${intentId}`), {
            name: 'refund',
            ...VENDOR_RETRY,
          });
          await DBOS.runStep(
            () =>
              Promise.resolve(
                steps.alert('PAYMENT_LATE_SUCCESS', 'P0', { intentId, orderId, refunded: true }),
              ),
            { name: 'alert' },
          );
          return 'FAILED';
        case 'NOT_PAYABLE':
          await DBOS.runStep(
            () =>
              Promise.resolve(
                steps.alert('PAYMENT_ON_CLOSED_ORDER', 'P0', { intentId, orderId, status: commit.status }),
              ),
            { name: 'alert' },
          );
          return commit.status;
        case 'PAID':
          if (commit.lateSuccess) {
            await DBOS.runStep(
              () =>
                Promise.resolve(
                  steps.alert('PAYMENT_LATE_SUCCESS', 'P1', { intentId, orderId, refunded: false }),
                ),
              { name: 'alert' },
            );
          }
          break;
        case 'ALREADY_PAID':
          break;
      }
      // VÕS § 55: the receipt goes out in the same run (<= 60 s), with its chained delivery proof
      await DBOS.runStep(() => steps.sendReceipt(orderId, intentId), {
        name: 'vos55-receipt',
        ...MAIL_RETRY,
      });
      return 'PAID';
    },
    { name: 'WF-01.OrderPaid' },
  );

  const zeroPaid = DBOS.registerWorkflow(
    async (orderId: string): Promise<string> => {
      const commit = await DBOS.runStep(() => steps.commitPaid(orderId, null), { name: 'commit-paid' });
      if (commit.kind !== 'PAID' && commit.kind !== 'ALREADY_PAID') return commit.kind;
      await DBOS.runStep(() => steps.sendReceipt(orderId, null), { name: 'vos55-receipt', ...MAIL_RETRY });
      return 'PAID';
    },
    { name: 'WF-01.OrderPaidZero' },
  );

  const close = DBOS.registerWorkflow(
    async (orderId: string, reason: CloseReason): Promise<CloseOutcome> => {
      const snap = await DBOS.runStep(() => steps.snapshot(orderId), { name: 'snapshot' });
      if (!snap.open) return 'NOT_OPEN';
      const intentId = snap.intentId;
      if (intentId !== null) {
        let canceled = false;
        for (let attempt = 0; attempt < 4 && !canceled; attempt += 1) {
          const state = await DBOS.runStep(() => steps.readIntent(intentId), {
            name: `read-intent-${attempt}`,
            ...VENDOR_RETRY,
          });
          if (state === 'succeeded') {
            // WF-01 owns a succeeded payment: the close never touches the order; it makes sure WF-01 runs even if
            // the webhook is late or lost (same deterministic id as the webhook's run) and waits for it to commit
            const child = await DBOS.startWorkflow(paid, { workflowID: orderPaidWorkflowId(intentId) })(
              intentId,
            );
            await child.getResult();
            return 'SUCCEEDED_NOOP';
          }
          if (state === 'processing') {
            await DBOS.runStep(() => steps.rearm(orderId), { name: 'rearm-processing' });
            return 'PROCESSING_REARMED';
          }
          if (state === 'canceled') {
            canceled = true;
            break;
          }
          const result = await DBOS.runStep(() => steps.cancelIntent(intentId, orderId, attempt), {
            name: `cancel-intent-${attempt}`,
            ...VENDOR_RETRY,
          });
          canceled = result === 'CANCELED';
        }
        if (!canceled) {
          await DBOS.runStep(
            () => Promise.resolve(steps.alert('CLOSE_ORDER_CANCEL_FAILED', 'P1', { orderId, intentId })),
            { name: 'alert' },
          );
          await DBOS.runStep(() => steps.rearm(orderId), { name: 'rearm-retry' });
          return 'CANCEL_FAILED';
        }
      }
      return DBOS.runStep(() => steps.commitClose(orderId, reason), { name: 'commit-close' });
    },
    { name: 'commerce.closeUnpaidOrder' },
  );

  const closeOrder = async (orderId: string, reason: CloseReason): Promise<CloseOutcome> => {
    const snap = await steps.snapshot(orderId);
    if (!snap.open) return 'NOT_OPEN';
    const handle = await DBOS.startWorkflow(close, {
      workflowID: `close-order:${orderId}:${reason}:${snap.rearmCount}`,
    })(orderId, reason);
    return handle.getResult();
  };

  const scenarioA = DBOS.registerWorkflow(
    async (orderId: string, itemId: string, choice: ScenarioAChoice): Promise<string> => {
      if (choice === 'CARD_REFUND') {
        const refunded = await DBOS.runStep(() => steps.scenarioARefund(orderId, itemId), {
          name: 'stripe-partial-refund',
          ...VENDOR_RETRY,
        });
        if (refunded === 'NOT_PENDING') return 'NOT_PENDING';
      }
      const done = await DBOS.runStep(
        async () => {
          const o =
            choice === 'CARD_REFUND'
              ? await steps.scenarioARefunded(itemId)
              : await steps.scenarioACredit(itemId);
          return o.kind === 'DONE'
            ? { done: true, amount: o.amountCents.toString(), orderRef: o.orderRef }
            : { done: false, amount: '0', orderRef: '' };
        },
        { name: choice === 'CARD_REFUND' ? 'record-refund' : 'mint-swap-credit' },
      );
      if (!done.done) return 'NOT_PENDING';
      await DBOS.runStep(
        () => steps.scenarioAMail(orderId, itemId, choice, BigInt(done.amount), done.orderRef),
        {
          name: 'email-refund-or-credit',
          ...MAIL_RETRY,
        },
      );
      return choice === 'CARD_REFUND' ? 'CARD_REFUNDED' : 'SWAP_CREDIT_ISSUED';
    },
    { name: 'WF-07.ScenarioAExec' },
  );

  const vest = DBOS.registerWorkflow(
    async (targetId: string, target: 'CREDIT' | 'CAC_PAYOUT'): Promise<string> =>
      DBOS.runStep(() => steps.vest(targetId, target), { name: 'vest' }),
    { name: 'WF-09.RewardVesting' },
  );

  const dispute = DBOS.registerWorkflow(
    async (disputeId: string, intentId: string): Promise<string> => {
      const r = await DBOS.runStep(() => steps.disputeCommit(intentId, disputeId), {
        name: 'dispute-commit',
      });
      await DBOS.runStep(
        () =>
          Promise.resolve(
            steps.alert('PAYMENT_DISPUTED', 'P0', {
              disputeId,
              orderId: r.orderId,
              clawedBack: r.clawedBack,
            }),
          ),
        { name: 'alert' },
      );
      return r.orderId === null ? 'UNKNOWN_ORDER' : 'DISPUTED';
    },
    { name: 'WF-10.Dispute' },
  );

  const linkExpiry = DBOS.registerWorkflow(
    async (linkId: string): Promise<string> => {
      const orderId = await DBOS.runStep(() => steps.expireLink(linkId), { name: 'expire-link' });
      if (orderId === null) return 'NOOP';
      const snap = await DBOS.runStep(() => steps.snapshot(orderId), { name: 'snapshot' });
      const handle = await DBOS.startWorkflow(close, {
        workflowID: `close-order:${orderId}:LINK_EXPIRED:${snap.rearmCount}`,
      })(orderId, 'LINK_EXPIRED');
      return handle.getResult();
    },
    { name: 'WF-18.ParentLinkExpiry' },
  );

  const run = async <A extends unknown[]>(
    wf: (...args: A) => Promise<string>,
    workflowID: string,
    ...args: A
  ): Promise<string> => (await DBOS.startWorkflow(wf, { workflowID })(...args)).getResult();

  return {
    closeUnpaidOrder: closeOrder,
    async orderPaid(intentId) {
      const handle = await DBOS.startWorkflow(paid, { workflowID: orderPaidWorkflowId(intentId) })(intentId);
      return { workflowId: handle.workflowID, result: handle.getResult() };
    },
    async zeroOrderPaid(orderId) {
      const handle = await DBOS.startWorkflow(zeroPaid, { workflowID: `order-paid:zero:${orderId}` })(
        orderId,
      );
      return { workflowId: handle.workflowID, result: handle.getResult() };
    },
    scenarioA: (orderId, itemId, choice) =>
      run(scenarioA, `scenario-a-exec:${itemId}`, orderId, itemId, choice),
    vest: (targetId, target) => run(vest, `vest:${targetId}`, targetId, target),
    dispute: (disputeId, intentId) => run(dispute, `dispute:${disputeId}`, disputeId, intentId),
    linkExpiry: (linkId) => run(linkExpiry, `parent-link-expiry:${linkId}`, linkId),
  };
}
