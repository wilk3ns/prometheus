import type { ApprovalResult, PendingRefundRequest, RefundApprovalPort, RefundApprover } from './ports.js';

/**
 * `RefundApprovalService.approve` (TC-20 2.5): one transaction in the port, then the driver is kicked for the released legs. The kick is
 * best effort by design: a missed kick leaves a PENDING leg whose timer is already armed, and the driver's tick claims it.
 */
export class RefundApprovalService {
  constructor(
    private readonly approvals: RefundApprovalPort,
    private readonly kick: (obligationIds: readonly string[]) => Promise<void>,
  ) {}

  async approve(requestId: string, approver: RefundApprover): Promise<ApprovalResult> {
    const out = await this.approvals.approve(requestId, approver);
    if (out.kind === 'APPROVED' && out.newlyApproved.length > 0)
      await this.kick(out.newlyApproved).catch(() => undefined);
    return out;
  }

  list(): Promise<readonly PendingRefundRequest[]> {
    return this.approvals.listPending();
  }
}
