import { ApiError, type STEP_UP_ACTIONS } from '@prometheus/contracts';
import type { z } from 'zod';
import { auditState } from '../domain/audit.js';
import { selfApproval, type SelfApproval } from '../domain/capabilities.js';
import type { ActionOutcome } from './action-runner.js';
import { withStepUpRefusal } from './db-refusal.js';
import type { ManualRefundPort } from './money-ports.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';

type Payload = z.output<(typeof STEP_UP_ACTIONS)['MANUAL_REFUND_REQUEST']['payload']>;

export interface ManualRefundResult {
  readonly request_id: string;
  readonly status: 'APPROVED' | 'PENDING_APPROVAL';
  /** Why the request waits for an approver; absent when it was approved by its own creator. */
  readonly queued_reason?: Exclude<SelfApproval, 'SELF'> | 'APPROVER_REFUSED';
  /** `false` for a replay of a request that already exists. */
  readonly created: boolean;
}

/**
 * `POST /api/v1/admin/orders/:orderId/refund` (ENG-T6 section 6 M2/M6; architect RBAC-MATRIX 4.3; founder 2026-12-10 "no need to approve a manual refund request", bounded by docs/08
 * L57 on 2026-12-10 U-2): a staff member opens a refund with ONE passkey. The request is its own approval exactly when `selfApproval` says so (SUPER_ADMIN always; another
 * role only when it holds `REFUND_APPROVE` AND the amount is within its cap); any other request queues for an approver and raises its ticket. The database re-checks both
 * (`commerce.refund_approve_core`) and the payload hash it recomputes is the one the passkey signed, so a tampered amount or reason refuses the self-approval at SQL.
 * A system-created request never takes this path (L5): those always queue.
 */
export class ManualRefundService {
  constructor(private readonly refunds: ManualRefundPort) {}

  async request(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: Payload,
  ): Promise<ActionOutcome<ManualRefundResult>> {
    return withStepUpRefusal(async () => {
      const amountCents = BigInt(p.amount_eur_cents);
      const opened = await this.refunds.open(tx.scope, {
        requestId: p.request_id,
        orderId: p.order_id,
        amountCents,
        reasonCode: p.reason_code,
        createdByAdminId: principal.adminId,
      });
      switch (opened.kind) {
        case 'ORDER_NOT_FOUND':
          throw new ApiError('NOT_FOUND');
        case 'NOT_REFUNDABLE':
          throw new ApiError('STATE_CONFLICT', opened.reason);
        case 'EXISTS': {
          // the same request id again is a client retry; for another order or amount it is a clash, never a second refund
          if (!opened.sameShape) throw new ApiError('DUPLICATE_REQUEST');
          return {
            result: { request_id: p.request_id, status: opened.status, created: false },
            audit: this.audit('MANUAL_REFUND_REQUEST_REPLAY', p, opened.status, false),
          };
        }
        case 'OPENED':
          break;
      }
      const cap = await this.refunds.refundCap(tx.scope, principal.adminId);
      const prior = await this.refunds.selfApprovedTotal(tx.scope, p.order_id, principal.adminId);
      const decision = selfApproval({
        role: principal.role,
        holdsRefundApprove: principal.capabilities.has('REFUND_APPROVE'),
        amountCents: p.amount_eur_cents,
        personalCapCents: cap === null ? null : Number(cap),
        priorSelfApprovedCents: Number(prior),
      });
      let queuedReason: ManualRefundResult['queued_reason'];
      if (decision === 'SELF') {
        const approved = await this.refunds.selfApprove(tx.scope, {
          requestId: p.request_id,
          adminId: principal.adminId,
          challengeSha256: proof.challengeSha256,
          reasonCode: p.reason_code,
        });
        if (approved.kind === 'APPROVED')
          return {
            result: { request_id: p.request_id, status: 'APPROVED', created: true },
            audit: this.audit('MANUAL_REFUND_REQUEST', p, 'APPROVED', true),
          };
        queuedReason = 'APPROVER_REFUSED';
      } else queuedReason = decision;
      await this.refunds.raisePendingTicket(tx.scope, { requestId: p.request_id, amountCents });
      return {
        result: {
          request_id: p.request_id,
          status: 'PENDING_APPROVAL',
          queued_reason: queuedReason,
          created: true,
        },
        audit: this.audit('MANUAL_REFUND_REQUEST', p, 'PENDING_APPROVAL', false),
      };
    });
  }

  private audit(
    action: string,
    p: Payload,
    status: 'APPROVED' | 'PENDING_APPROVAL',
    selfApproved: boolean,
  ): ActionOutcome<ManualRefundResult>['audit'] {
    return {
      action,
      targetType: 'REFUND_REQUEST',
      targetId: p.request_id,
      after: auditState({
        request_status: status,
        amount_cents: p.amount_eur_cents,
        reason_code: p.reason_code,
        leg_count: 1,
        self_approved: selfApproved,
      }),
      reason: `manual refund: ${p.reason_code}`,
    };
  }
}
