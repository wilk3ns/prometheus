import { ApiError, type STEP_UP_ACTIONS } from '@prometheus/contracts';
import { pgErrorCode } from '@prometheus/db';
import type { z } from 'zod';
import { auditState } from '../domain/audit.js';
import { StepUpRefusedError, type ActionOutcome } from './action-runner.js';
import type { BreakerClearPort } from './ops-ports.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';

type Payload = z.output<(typeof STEP_UP_ACTIONS)['BREAKER_CLEAR']['payload']>;

/**
 * `POST /api/v1/admin/breakers/:breakerId/clear` (WF-15, ENG-T6 section 6): the founder clears a tripped economics breaker with a step-up. The database decides:
 * `econ.clear_breaker` re-proves the consumed challenge for `BREAKER_CLEAR` in the same transaction. Clearing a breaker that is already GREEN changes nothing and
 * is audited as `BREAKER_CLEAR_REPLAY`, so a repeated or raced click leaves a trace of its own (the same convention as `REFUND_APPROVE_REPLAY`).
 */
export class BreakerClearService {
  constructor(private readonly breakers: BreakerClearPort) {}

  async clear(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: Payload,
    breakerParam: string,
  ): Promise<ActionOutcome<{ breaker_id: string; cleared: boolean }>> {
    if (p.breaker_id !== breakerParam)
      throw new ApiError('VALIDATION_FAILED', 'payload.breaker_id must equal the path');
    let fromState: string;
    try {
      ({ fromState } = await this.breakers.clear(tx.scope, {
        breakerId: p.breaker_id,
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        reason: p.reason,
      }));
    } catch (error) {
      const code = pgErrorCode(error);
      const message = error instanceof Error ? error.message : '';
      if (code === '22023' && /BREAKER_UNKNOWN/.test(message)) throw new ApiError('NOT_FOUND');
      // refused INSIDE the database after the verifier accepted: the runner records the security event
      if (
        code === '42501' &&
        /STEP_UP_NOT_CONSUMED_IN_TX|CAPABILITY_NOT_GRANTED|BREAKER_CLEAR_PAYLOAD_UNBOUND/.test(message)
      )
        throw new StepUpRefusedError('CAPABILITY_NOT_GRANTED');
      throw error;
    }
    const cleared = fromState !== 'GREEN';
    return {
      result: { breaker_id: p.breaker_id, cleared },
      audit: {
        action: cleared ? 'BREAKER_CLEAR' : 'BREAKER_CLEAR_REPLAY',
        targetType: 'BREAKER',
        targetId: `BREAKER:${p.breaker_id}`,
        before: auditState({ breaker_status: fromState }),
        after: auditState({ breaker_status: 'GREEN' }),
        reason: p.reason,
      },
    };
  }
}
