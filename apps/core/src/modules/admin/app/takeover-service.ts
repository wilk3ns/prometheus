import { ApiError, type TakeoverPayload } from '@prometheus/contracts';
import { auditState } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import type { AdminPrincipal, AdminTx, StepUpProof, ThreadTakeoverPort } from './ports.js';

/**
 * `POST /admin/applicants/:applicantId/human-takeover` (ENG-T6 section 6 item 1, TC-19 M-B1 carry): a human takes a student's conversation over from the
 * counselor, or hands it back. The flag is read by the counselor before every turn (a takeover short-circuits the model), so it is a step-up action.
 * Idempotent: setting the state the thread already has changes nothing and says so in the audit row.
 */
export class TakeoverService {
  constructor(private readonly threads: ThreadTakeoverPort) {}

  async apply(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: TakeoverPayload,
  ): Promise<ActionOutcome<{ readonly active: boolean; readonly changed: boolean }>> {
    const previous = await this.threads.set(tx.scope, {
      applicantId: p.applicant_id,
      active: p.active,
      adminId: principal.adminId,
      challengeSha256: proof.challengeSha256,
      reasonCode: p.reason_code,
      reason: p.reason,
    });
    if (previous === undefined) throw new ApiError('NOT_FOUND');
    return {
      result: { active: p.active, changed: previous.wasActive !== p.active },
      audit: {
        action: p.active ? 'HUMAN_TAKEOVER_STARTED' : 'HUMAN_TAKEOVER_ENDED',
        targetType: 'APPLICANT_THREAD',
        targetId: p.applicant_id,
        before: auditState({ human_takeover_active: previous.wasActive }),
        after: auditState({ human_takeover_active: p.active, reason_code: p.reason_code }),
        reason: p.reason,
      },
    };
  }
}
