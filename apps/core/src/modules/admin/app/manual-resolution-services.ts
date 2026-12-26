import {
  ApiError,
  type ApplicantMessageInput,
  type ApplicationNoteCode,
  type DocOverridePayload,
  type STEP_UP_ACTIONS,
  type WaiverReasonCode,
} from '@prometheus/contracts';
import type { ServerEventPort } from '@prometheus/infra-ports';
import type { z } from 'zod';
import { auditState } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import { withStepUpRefusal } from './db-refusal.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';
import type {
  ApplicationOpsPort,
  DisputeUnlockPort,
  DocumentOpsPort,
  HumanMessagePort,
  ProfileCorrectionPort,
  MinorChecklistPort,
  MinorOrdersPort,
} from './resolution-ports.js';

type ProfilePayload = z.output<(typeof STEP_UP_ACTIONS)['PROFILE_CORRECTION']['payload']>;

/**
 * `POST /admin/documents/:docId/override` (docs/08 Module 3 "Manual Document Override"): approve or refuse a document the pipeline parked for a human. The Art. 9 row policy
 * (lock L3) was applied by the registration before this runs; the database definer re-proves the step-up and moves ONLY a `NEEDS_HUMAN_GLANCE` document.
 */
export class DocumentOverrideService {
  constructor(private readonly documents: DocumentOpsPort) {}

  override(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: DocOverridePayload,
  ): Promise<
    ActionOutcome<{ document_id: string; status: 'VALIDATED' | 'REJECTED'; checklist_validated: number }>
  > {
    return withStepUpRefusal(async () => {
      const out = await this.documents.override(tx.scope, {
        documentId: p.document_id,
        decision: p.decision,
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        reason: p.reason,
      });
      if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
      // the three Article 9 walls of the database answer 403 with their own code (nothing is consumed: the transaction rolls back)
      if (out.kind === 'REFUSED' && out.code.startsWith('ART9_')) throw new ApiError('FORBIDDEN', out.code);
      if (out.kind === 'REFUSED') throw new ApiError('STATE_CONFLICT', `DOCUMENT_OVERRIDE_${out.code}`);
      return {
        result: {
          document_id: p.document_id,
          status: out.status,
          checklist_validated: out.checklistValidated,
        },
        audit: {
          action: out.status === 'VALIDATED' ? 'DOC_OVERRIDE_APPROVED' : 'DOC_OVERRIDE_REJECTED',
          targetType: 'DOCUMENT',
          targetId: p.document_id,
          before: auditState({ validation_status: 'NEEDS_HUMAN_GLANCE' }),
          after: auditState({ validation_status: out.status, validated_count: out.checklistValidated }),
          reason: p.reason,
        },
      };
    });
  }
}

/** `POST /admin/applicants/:applicantId/profile-correction`: the 0020 definer behind its route; a constraint of the profile is a 422 and nothing is changed. */
export class ProfileCorrectionService {
  constructor(
    private readonly profiles: ProfileCorrectionPort,
    private readonly orders: MinorOrdersPort,
    private readonly checklists: MinorChecklistPort,
  ) {}

  correct(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    p: ProfilePayload,
  ): Promise<ActionOutcome<{ applicant_id: string; profile_version: number }>> {
    return withStepUpRefusal(async () => {
      const correction = {
        adminId: principal.adminId,
        challengeSha256: proof.challengeSha256,
        applicantId: p.applicant_id,
      };
      // the commerce mutex and the student's row first: no checkout or payment decides on a profile that is changing
      if (!(await this.orders.lockStudent(tx.scope, p.applicant_id))) throw new ApiError('NOT_FOUND');
      const out = await this.profiles.correct(tx.scope, {
        ...correction,
        dob: p.dob,
        citizenshipCountry: p.citizenship_country,
        residenceCountry: p.residence_country,
        minorNoticeAckAt: p.minor_notice_ack_at,
        minorNoticeCopySha256: p.minor_notice_copy_sha256,
        reason: p.reason,
      });
      if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
      if (out.kind === 'REFUSED')
        throw new ApiError('VALIDATION_FAILED', `PROFILE_CONSTRAINT_${out.constraint}`);
      const orders = out.becameMinor ? await this.orders.applyToOrders(tx.scope, correction) : undefined;
      const applications = out.becameMinor
        ? await this.checklists.extendForMinor(tx.scope, correction)
        : undefined;
      return {
        result: { applicant_id: p.applicant_id, profile_version: out.profileVersion },
        audit: {
          action: 'PROFILE_CORRECTION',
          targetType: 'APPLICANT',
          targetId: p.applicant_id,
          after: auditState({
            profile_version: out.profileVersion,
            ...(orders === undefined || applications === undefined
              ? {}
              : {
                  closing_order_count: orders.closingOrderIds.length,
                  paid_order_count: orders.paidOrderIds.length,
                  minor_application_count: applications.length,
                }),
          }),
          reason: p.reason,
        },
      };
    });
  }
}

/** `POST /admin/applicants/:applicantId/messages` (docs/08 Module 3): a staff reply, only while the human takeover is active (the row's own trigger enforces it too). */
export class ApplicantMessageService {
  constructor(private readonly messages: HumanMessagePort) {}

  async send(
    tx: AdminTx,
    principal: AdminPrincipal,
    applicantId: string,
    input: ApplicantMessageInput,
  ): Promise<
    ActionOutcome<{ message_id: string; replay: boolean; delivery: 'TELEGRAM_QUEUED' | 'WEB_ONLY' | null }>
  > {
    const out = await this.messages.send(tx.scope, {
      applicantId,
      adminId: principal.adminId,
      clientMessageId: input.client_message_id,
      content: input.content,
    });
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (out.kind === 'NO_TAKEOVER') throw new ApiError('STATE_CONFLICT', 'TAKEOVER_NOT_ACTIVE');
    return {
      // a replay queued nothing new: its delivery is the first send's, which this answer does not repeat
      result: {
        message_id: out.messageId,
        replay: out.kind === 'REPLAY',
        delivery: out.kind === 'SENT' ? out.delivery : null,
      },
      audit: {
        action: out.kind === 'SENT' ? 'APPLICANT_MESSAGE_SENT' : 'APPLICANT_MESSAGE_REPLAY',
        targetType: 'APPLICANT_THREAD',
        targetId: applicantId,
        after: auditState({ message_id: out.messageId, length_count: input.content.length }),
        reason: 'staff reply during a human takeover',
      },
    };
  }
}

/** The four application actions (docs/08 Module 3 "Application Controls"; ENG-T6 section 6 M3). None is a step-up (the matrix: S and O, audited); each is a compare-and-swap of its own port. */
export class ApplicationOpsService {
  constructor(
    private readonly applications: ApplicationOpsPort,
    private readonly disputes: DisputeUnlockPort,
    /** Funnel step 9 (`portal_submitted`) is true for an operator's record exactly as for the student's own tap: told after the commit. */
    private readonly events: ServerEventPort,
  ) {}

  async resolveOpsReview(
    tx: AdminTx,
    applicationId: string,
    note: ApplicationNoteCode,
  ): Promise<ActionOutcome<{ application_id: string; status: string }>> {
    const out = await this.applications.closeIneligible(tx.scope, applicationId);
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (out.kind === 'WRONG_STATUS') throw new ApiError('STATE_CONFLICT', `APPLICATION_IS_${out.status}`);
    if (out.kind === 'REFUSED') throw new ApiError('STATE_CONFLICT', out.code);
    return {
      result: { application_id: applicationId, status: out.toStatus },
      audit: {
        action: 'APPLICATION_OPS_REVIEW_RESOLVED',
        targetType: 'APPLICATION',
        targetId: applicationId,
        before: auditState({ application_status: out.fromStatus }),
        after: auditState({ application_status: out.toStatus, note_code: note }),
        reason: `ops review closed as ineligible (${note})`,
      },
    };
  }

  /** `POST /applications/:id/re-resolve`: WF-02 is re-driven (a new attempt the WF-21 sweep starts); the audit row names the two statuses and the attempt number, never the applicant. */
  async reResolve(
    tx: AdminTx,
    applicationId: string,
    note: ApplicationNoteCode,
  ): Promise<ActionOutcome<{ application_id: string; status: string; attempt: number }>> {
    const out = await this.applications.reResolve(tx.scope, applicationId);
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (out.kind === 'WRONG_STATUS') throw new ApiError('STATE_CONFLICT', `APPLICATION_IS_${out.status}`);
    if (out.kind === 'REFUSED') throw new ApiError('STATE_CONFLICT', out.code);
    return {
      result: { application_id: applicationId, status: out.toStatus, attempt: out.attempt },
      audit: {
        action: 'APPLICATION_RE_RESOLVED',
        targetType: 'APPLICATION',
        targetId: applicationId,
        before: auditState({ application_status: out.fromStatus }),
        after: auditState({
          application_status: out.toStatus,
          attempt_count: out.attempt,
          note_code: note,
        }),
        reason: `WF-02 re-driven by an operator (${note})`,
      },
    };
  }

  async unlockDisputeSwap(
    tx: AdminTx,
    principal: AdminPrincipal,
    applicationId: string,
    note: ApplicationNoteCode,
  ): Promise<ActionOutcome<{ application_id: string; cleared: number }>> {
    const out = await this.disputes.unlock(tx.scope, { applicationId, adminId: principal.adminId });
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (out.kind === 'REFUSED') throw new ApiError('STATE_CONFLICT', out.code);
    return {
      result: { application_id: applicationId, cleared: out.cleared },
      audit: {
        action: 'APPLICATION_DISPUTE_SWAP_UNLOCKED',
        targetType: 'APPLICATION',
        targetId: applicationId,
        after: auditState({ cleared_count: out.cleared, note_code: note }),
        reason: `won dispute: swap lock cleared (${note})`,
      },
    };
  }

  async markSubmitted(
    tx: AdminTx,
    applicationId: string,
    input: { readonly externalApplicationRef: string | undefined; readonly note: ApplicationNoteCode },
  ): Promise<ActionOutcome<{ application_id: string; status: string; portal_check_scheduled: boolean }>> {
    const out = await this.applications.markSubmitted(tx.scope, {
      applicationId,
      externalApplicationRef: input.externalApplicationRef,
    });
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (out.kind === 'WRONG_STATUS') throw new ApiError('STATE_CONFLICT', `APPLICATION_IS_${out.status}`);
    if (out.kind === 'REFUSED') throw new ApiError('STATE_CONFLICT', out.code);
    return {
      result: {
        application_id: applicationId,
        status: out.toStatus,
        portal_check_scheduled: out.remindersScheduled,
      },
      afterCommit: () => this.events.emit(out.applicantId, 'portal_submitted'),
      audit: {
        action: 'APPLICATION_MARKED_SUBMITTED',
        targetType: 'APPLICATION',
        targetId: applicationId,
        before: auditState({ application_status: out.fromStatus }),
        after: auditState({
          application_status: out.toStatus,
          note_code: input.note,
          precondition_code: 'STUDENT_HANDOVER_STARTED',
        }),
        reason: `recorded as submitted on the student's behalf (${input.note})`,
      },
    };
  }

  async waiveItem(
    tx: AdminTx,
    principal: AdminPrincipal,
    applicationId: string,
    itemId: string,
    reason: WaiverReasonCode,
  ): Promise<ActionOutcome<{ item_id: string; application_status: string }>> {
    const out = await this.applications.waiveItem(tx.scope, {
      applicationId,
      itemId,
      adminId: principal.adminId,
      reason,
    });
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (out.kind === 'REFUSED') throw new ApiError('STATE_CONFLICT', out.code);
    return {
      result: { item_id: itemId, application_status: out.applicationStatus },
      audit: {
        action: 'CHECKLIST_ITEM_WAIVED',
        targetType: 'CHECKLIST_ITEM',
        targetId: itemId,
        after: auditState({
          item_status: 'WAIVED',
          waiver_code: reason,
          application_status: out.applicationStatus,
        }),
        reason: `checklist item waived (${reason})`,
      },
    };
  }
}
