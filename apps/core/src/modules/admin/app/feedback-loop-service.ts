import { ApiError } from '@prometheus/contracts';
import { pgErrorCode } from '@prometheus/db';
import { z } from 'zod';
import type { IncidentSinkPort } from '../../ops/index.js';
import { incidentKey } from '../../ops/index.js';
import { auditState } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import { withStepUpRefusal } from './db-refusal.js';
import type { CommentRedactionPort, FeedbackEventFacts, FeedbackEventPort } from './intelligence-ports.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';

const EventId = z.uuid();

/**
 * M7's three actions on one feedback event (ENG-T6 section 6; docs/08 Module 7 "Replay + Escalate + Resolve"). An id that is not a UUID names no event: 404, like an unknown one.
 *   escalate        a P1 ticket for the student-side team, raised in the SAME transaction (a rolled-back request leaves none); refused for an event whose loop is already closed
 *   resolve-loop    compare-and-swap of `loop_resolved_at`: the first resolver wins, the second is a 409
 *   redact-comment  `fb.fn_redact_comment` behind a step-up. A second redaction (the comment is already `[REMOVED]`, or a concurrent one won) is a no-op that is AUDITED as its own
 *                   action `FEEDBACK_COMMENT_REDACT_REPLAY` (reviewer M-7), so the log never claims a removal twice
 */
export class FeedbackLoopService {
  constructor(
    private readonly events: FeedbackEventPort,
    private readonly moderation: CommentRedactionPort,
    private readonly incidents: IncidentSinkPort,
  ) {}

  private async existing(
    tx: AdminTx,
    eventIdParam: string,
  ): Promise<{ id: string; facts: FeedbackEventFacts }> {
    const parsed = EventId.safeParse(eventIdParam);
    if (!parsed.success) throw new ApiError('NOT_FOUND');
    const facts = await this.events.find(tx.scope, parsed.data);
    if (facts === undefined) throw new ApiError('NOT_FOUND');
    return { id: parsed.data, facts };
  }

  async escalate(
    tx: AdminTx,
    eventIdParam: string,
  ): Promise<ActionOutcome<{ event_id: string; escalated: true }>> {
    const { id, facts } = await this.existing(tx, eventIdParam);
    if (facts.loopResolved) throw new ApiError('STATE_CONFLICT', 'LOOP_ALREADY_RESOLVED');
    await this.incidents.raiseIn(tx.scope, {
      priority: 'P1',
      category: 'FEEDBACK_ESCALATION',
      dedupeKey: incidentKey('feedback-escalation', id),
      applicantId: facts.applicantId,
      summary: { eventId: id, subjectType: facts.subjectType },
    });
    return {
      result: { event_id: id, escalated: true },
      audit: {
        action: 'LOOKING_GLASS_ESCALATE',
        targetType: 'FEEDBACK_EVENT',
        targetId: id,
        reason: 'feedback event escalated to the student-side team',
      },
    };
  }

  async resolveLoop(
    tx: AdminTx,
    principal: AdminPrincipal,
    eventIdParam: string,
    noteCode: string,
  ): Promise<ActionOutcome<{ event_id: string; loop_resolved: true }>> {
    const { id } = await this.existing(tx, eventIdParam);
    const outcome = await this.events.resolveLoop(tx.scope, { eventId: id, adminId: principal.adminId });
    if (outcome === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (outcome === 'ALREADY_RESOLVED') throw new ApiError('STATE_CONFLICT', 'LOOP_ALREADY_RESOLVED');
    return {
      result: { event_id: id, loop_resolved: true },
      audit: {
        action: 'LOOKING_GLASS_LOOP_RESOLVE',
        targetType: 'FEEDBACK_EVENT',
        targetId: id,
        before: auditState({ loop_resolved: false }),
        after: auditState({ loop_resolved: true }),
        reason: `feedback loop closed: ${noteCode}`,
      },
    };
  }

  async redactComment(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    payload: { readonly event_id: string; readonly reason: string },
  ): Promise<ActionOutcome<{ event_id: string; redacted: boolean }>> {
    const { id, facts } = await this.existing(tx, payload.event_id);
    // an event that never had a comment has nothing to remove: refused BEFORE the function, so the consumed challenge rolls back with the 409
    if (facts.comment === 'NONE') throw new ApiError('STATE_CONFLICT', 'NO_COMMENT');
    const redacted = await withStepUpRefusal(() =>
      this.moderation
        .redactComment(tx.scope, {
          eventId: id,
          adminId: principal.adminId,
          challengeSha256: proof.challengeSha256,
          reason: payload.reason,
        })
        .catch((error: unknown) => {
          // the function trims the reason; a reason that is only blanks passed the schema's length and is a bad request, not a server fault
          if (pgErrorCode(error) === '22023')
            throw new ApiError('VALIDATION_FAILED', 'REDACTION_REASON_TOO_SHORT');
          throw error;
        }),
    );
    return {
      result: { event_id: id, redacted },
      audit: {
        action: redacted ? 'FEEDBACK_COMMENT_REDACT' : 'FEEDBACK_COMMENT_REDACT_REPLAY',
        targetType: 'FEEDBACK_EVENT',
        targetId: id,
        before: auditState({ comment_removed: !redacted }),
        after: auditState({ comment_removed: true }),
        reason: payload.reason,
      },
    };
  }
}
