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

/**
 * The run id to start or join for `base`. A deterministic id makes a replay join the same run, but a run that ended
 * in ERROR would replay its recorded error forever (a retried timer / webhook could never make progress), so the next
 * attempt gets `base:r1`, `base:r2`, ... Every step is idempotent (vendor keys, conditional commits).
 */
async function liveRunId(base: string): Promise<string> {
  for (let n = 0; ; n += 1) {
    const id = n === 0 ? base : `${base}:r${n}`;
    const status = await DBOS.getWorkflowStatus(id);
    if (status === null || (status.status !== 'ERROR' && status.status !== 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'))
      return id;
  }
}

/** The newest existing run of `base` (`base` itself when none exists). */
async function latestRunId(base: string): Promise<string> {
  let latest = base;
  for (let n = 1; (await DBOS.getWorkflowStatus(`${base}:r${n}`)) !== null; n += 1) latest = `${base}:r${n}`;
  return latest;
}

export function registerCommerceWorkflows(steps: PaymentLifecycle): CommerceWorkflowsPort {
  const alert = (
    event: string,
    severity: 'P0' | 'P1' | 'P2',
    fields: Record<string, unknown>,
    name = 'alert',
  ) => DBOS.runStep(() => Promise.resolve(steps.alert(event, severity, fields)), { name });

  /**
   * VÕS § 55 receipt as its OWN durable workflow (`order-receipt:${orderId}`), started and NOT awaited by WF-01:
   * mail retries never hold up WF-01, `closeUnpaidOrder` or the WF-21 timer sweep (review M-6). Idempotent: a
   * delivered order is never mailed twice.
   */
  const receipt = DBOS.registerWorkflow(
    async (orderId: string, intentId: string | null): Promise<boolean> => {
      try {
        return await DBOS.runStep(() => steps.sendReceipt(orderId, intentId), {
          name: 'vos55-receipt',
          ...MAIL_RETRY,
        });
      } catch (error) {
        await alert('RECEIPT_DELIVERY_FAILED', 'P0', { orderId });
        throw error;
      }
    },
    { name: 'WF-01R.OrderReceipt' },
  );
  const startReceipt = async (orderId: string, intentId: string | null) => {
    await DBOS.startWorkflow(receipt, { workflowID: await liveRunId(`order-receipt:${orderId}`) })(
      orderId,
      intentId,
    );
  };

  /**
   * Full refund FIRST; only once the vendor confirmed it does the order become FAILED with its credit reservations
   * released (one SERIALIZABLE transaction, review H-2 / ruling item 4). A refund that keeps failing leaves the order
   * FAILED with its credits RESERVED and raises P0 `PAYMENT_REFUND_FAILED` (ops).
   */
  const refundThenRelease = async (
    intentId: string,
    orderId: string,
    key: string,
    event: string,
    severity: 'P0' | 'P1',
  ): Promise<string> => {
    try {
      await DBOS.runStep(() => steps.refund(intentId, key), { name: 'refund', ...VENDOR_RETRY });
    } catch {
      await DBOS.runStep(() => steps.markFailed(orderId), { name: 'mark-failed' });
      await alert('PAYMENT_REFUND_FAILED', 'P0', { intentId, orderId, refundKey: key, creditsKept: true });
      return 'FAILED';
    }
    const released = await DBOS.runStep(() => steps.failAndRelease(orderId), { name: 'fail-and-release' });
    await alert(event, severity, { intentId, orderId, refunded: true, creditsReleased: released });
    return 'FAILED';
  };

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
          await alert('PAYMENT_MISMATCH', 'P0', { intentId, reason: 'UNKNOWN_ORDER' });
          return 'UNKNOWN_ORDER';
        case 'MISMATCH':
          // credits stay RESERVED: released only by an audited ops action (architect ruling item 4, T6)
          await DBOS.runStep(() => steps.markFailed(verdict.orderId), { name: 'mark-failed' });
          await alert('PAYMENT_MISMATCH', 'P0', { intentId, orderId: verdict.orderId, creditsKept: true });
          return 'FAILED';
        case 'FOREIGN_INTENT':
          // review M-4: a second / detached / orphaned payment never touches the order; it is refunded in full
          try {
            await DBOS.runStep(() => steps.refund(intentId, `foreign-intent-refund:${intentId}`), {
              name: 'refund',
              ...VENDOR_RETRY,
            });
          } catch {
            await alert('PAYMENT_REFUND_FAILED', 'P0', {
              intentId,
              orderId: verdict.orderId,
              reason: 'FOREIGN_INTENT',
            });
            return 'FOREIGN_INTENT';
          }
          await alert('PAYMENT_FOREIGN_INTENT_REFUNDED', 'P0', { intentId, orderId: verdict.orderId });
          return 'FOREIGN_INTENT_REFUNDED';
        case 'EU_RESIDENCY':
          return refundThenRelease(
            intentId,
            verdict.orderId,
            `eu-residency-refund:${intentId}`,
            'EU_RESIDENCY_NOT_SUPPORTED',
            'P1',
          );
        case 'OK':
          break;
      }
      const orderId = verdict.orderId;
      const commit = await DBOS.runStep(() => steps.commitPaid(orderId, intentId), { name: 'commit-paid' });
      switch (commit.kind) {
        case 'LATE_SUCCESS_UNFUNDED':
          return refundThenRelease(
            intentId,
            orderId,
            `late-success-refund:${intentId}`,
            'PAYMENT_LATE_SUCCESS',
            'P0',
          );
        case 'SWAP_STALE':
          return refundThenRelease(
            intentId,
            orderId,
            `swap-stale-refund:${intentId}`,
            'PAYMENT_SWAP_STALE',
            'P0',
          );
        case 'NOT_PAYABLE':
          await alert('PAYMENT_ON_CLOSED_ORDER', 'P0', { intentId, orderId, status: commit.status });
          return commit.status;
        case 'PAID':
          if (commit.lateSuccess)
            await alert('PAYMENT_LATE_SUCCESS', 'P1', { intentId, orderId, refunded: false });
          break;
        case 'ALREADY_PAID':
          break;
      }
      await startReceipt(orderId, intentId);
      return 'PAID';
    },
    { name: 'WF-01.OrderPaid' },
  );

  const zeroPaid = DBOS.registerWorkflow(
    async (orderId: string): Promise<string> => {
      const commit = await DBOS.runStep(() => steps.commitPaid(orderId, null), { name: 'commit-paid' });
      if (commit.kind === 'SWAP_STALE') {
        // nothing was charged: FAILED + release, P0
        const released = await DBOS.runStep(() => steps.failAndRelease(orderId), {
          name: 'fail-and-release',
        });
        await alert('PAYMENT_SWAP_STALE', 'P0', { orderId, refunded: false, creditsReleased: released });
        return 'FAILED';
      }
      if (commit.kind !== 'PAID' && commit.kind !== 'ALREADY_PAID') return commit.kind;
      await startReceipt(orderId, null);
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
            const child = await DBOS.startWorkflow(paid, {
              workflowID: await liveRunId(orderPaidWorkflowId(intentId)),
            })(intentId);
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
      workflowID: await liveRunId(`close-order:${orderId}:${reason}:${snap.rearmCount}`),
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
        workflowID: await liveRunId(`close-order:${orderId}:LINK_EXPIRED:${snap.rearmCount}`),
      })(orderId, 'LINK_EXPIRED');
      return handle.getResult();
    },
    { name: 'WF-18.ParentLinkExpiry' },
  );

  const run = async <A extends unknown[]>(
    wf: (...args: A) => Promise<string>,
    workflowID: string,
    ...args: A
  ): Promise<string> =>
    (await DBOS.startWorkflow(wf, { workflowID: await liveRunId(workflowID) })(...args)).getResult();

  return {
    closeUnpaidOrder: closeOrder,
    async orderPaid(intentId) {
      const handle = await DBOS.startWorkflow(paid, {
        workflowID: await liveRunId(orderPaidWorkflowId(intentId)),
      })(intentId);
      return { workflowId: handle.workflowID, result: handle.getResult() };
    },
    async zeroOrderPaid(orderId) {
      const handle = await DBOS.startWorkflow(zeroPaid, {
        workflowID: await liveRunId(`order-paid:zero:${orderId}`),
      })(orderId);
      return { workflowId: handle.workflowID, result: handle.getResult() };
    },
    async receiptPending(orderId) {
      const status = await DBOS.getWorkflowStatus(await latestRunId(`order-receipt:${orderId}`));
      // no run yet: WF-01 committed PAID and is about to start it
      return status === null || ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED'].includes(status.status);
    },
    scenarioA: (orderId, itemId, choice) =>
      run(scenarioA, `scenario-a-exec:${itemId}`, orderId, itemId, choice),
    vest: (targetId, target) => run(vest, `vest:${targetId}`, targetId, target),
    dispute: (disputeId, intentId) => run(dispute, `dispute:${disputeId}`, disputeId, intentId),
    linkExpiry: (linkId) => run(linkExpiry, `parent-link-expiry:${linkId}`, linkId),
  };
}
