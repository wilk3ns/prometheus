import {
  ApiError,
  ApplicantMessageInput,
  ChecklistWaiveInput,
  MarkSubmittedInput,
  ReResolveInput,
  ResolveOpsReviewInput,
  UnlockDisputeSwapInput,
} from '@prometheus/contracts';
import type { z } from 'zod';
import type {
  Applicant360Service,
  BreakGlassService,
  DocumentBreakGlassService,
} from '../app/break-glass-service.js';
import type {
  ApplicantMessageService,
  ApplicationOpsService,
  DocumentOverrideService,
  ProfileCorrectionService,
} from '../app/manual-resolution-services.js';
import type { StepUpProof } from '../app/ports.js';
import type { ActionCtx, AdminRouteHandler } from './admin-route-table.js';
import { stepUpHandler, type AdminHandlerPart } from './handler-kit.js';

export interface ResolutionHandlerDeps {
  readonly applicant360: Applicant360Service;
  readonly breakGlass: BreakGlassService;
  readonly documentView: DocumentBreakGlassService;
  readonly documentOverride: DocumentOverrideService;
  readonly profileCorrection: ProfileCorrectionService;
  readonly applicantMessages: ApplicantMessageService;
  readonly applicationOps: ApplicationOpsService;
}

type ResolutionId =
  | 'APPLICANT_360'
  | 'APPLICANT_PII_REVEAL'
  | 'DOCUMENT_BREAK_GLASS_OPEN'
  | 'DOCUMENT_BREAK_GLASS_GET'
  | 'DOCUMENT_OVERRIDE'
  | 'APPLICANT_PROFILE_CORRECTION'
  | 'APPLICANT_MESSAGE'
  | 'APPLICATION_RESOLVE_OPS_REVIEW'
  | 'APPLICATION_UNLOCK_DISPUTE_SWAP'
  | 'APPLICATION_RE_RESOLVE'
  | 'APPLICATION_MARK_SUBMITTED'
  | 'CHECKLIST_ITEM_WAIVE';

const proofOf = (ctx: ActionCtx): StepUpProof => {
  if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
  return ctx.stepUp;
};
const param = (ctx: { readonly pathParams: Readonly<Record<string, string>> }, name: string): string =>
  ctx.pathParams[name] ?? '';

/**
 * M3 (ENG-T6 section 6 M3): the student 360 view (masked unless a live grant), the two break-glass openings, the manual document override, the profile correction, a staff
 * message inside a takeover and the four application actions. A handler never checks a role, never opens a transaction and never calls the runner; the Art. 9 row policy and the
 * grant lookup are the registration's, evaluated in the request's own transaction.
 */
export function resolutionHandlers(d: ResolutionHandlerDeps): AdminHandlerPart<ResolutionId> {
  return {
    APPLICANT_360: {
      kind: 'READ',
      query: (tx, ctx) => d.applicant360.read(tx, ctx.principal, param(ctx, 'applicantId'), ctx.grant),
    },
    APPLICANT_PII_REVEAL: stepUpHandler(
      'BREAK_GLASS_APPLICANT_PII',
      (tx, p, ctx) => d.breakGlass.revealApplicantPii(tx, ctx.principal, proofOf(ctx), p),
      201,
    ),
    DOCUMENT_BREAK_GLASS_OPEN: stepUpHandler(
      'BREAK_GLASS_DOCUMENT',
      (tx, p, ctx) => d.breakGlass.openDocument(tx, ctx.principal, proofOf(ctx), p),
      201,
    ),
    DOCUMENT_BREAK_GLASS_GET: {
      kind: 'READ',
      query: (tx, ctx) => d.documentView.read(tx, param(ctx, 'docId'), ctx.grant),
    },
    DOCUMENT_OVERRIDE: stepUpHandler('DOC_OVERRIDE', (tx, p, ctx) =>
      d.documentOverride.override(tx, ctx.principal, proofOf(ctx), p),
    ),
    APPLICANT_PROFILE_CORRECTION: stepUpHandler('PROFILE_CORRECTION', (tx, p, ctx) =>
      d.profileCorrection.correct(tx, ctx.principal, proofOf(ctx), p),
    ),
    APPLICANT_MESSAGE: mutation(
      ApplicantMessageInput,
      (tx, body, ctx) => d.applicantMessages.send(tx, ctx.principal, param(ctx, 'applicantId'), body),
      // a new message is 201, the same client_message_id again is the existing one, 200
      (result) => ((result as { replay: boolean }).replay ? 200 : 201),
    ),
    APPLICATION_RESOLVE_OPS_REVIEW: mutation(ResolveOpsReviewInput, (tx, body, ctx) =>
      d.applicationOps.resolveOpsReview(tx, param(ctx, 'applicationId'), body.note_code),
    ),
    APPLICATION_RE_RESOLVE: mutation(ReResolveInput, (tx, body, ctx) =>
      d.applicationOps.reResolve(tx, param(ctx, 'applicationId'), body.note_code),
    ),
    APPLICATION_UNLOCK_DISPUTE_SWAP: mutation(UnlockDisputeSwapInput, (tx, body, ctx) =>
      d.applicationOps.unlockDisputeSwap(tx, ctx.principal, param(ctx, 'applicationId'), body.note_code),
    ),
    APPLICATION_MARK_SUBMITTED: mutation(MarkSubmittedInput, (tx, body, ctx) =>
      d.applicationOps.markSubmitted(tx, param(ctx, 'applicationId'), {
        externalApplicationRef: body.external_application_ref,
        note: body.note_code,
      }),
    ),
    CHECKLIST_ITEM_WAIVE: mutation(ChecklistWaiveInput, (tx, body, ctx) =>
      d.applicationOps.waiveItem(
        tx,
        ctx.principal,
        param(ctx, 'applicationId'),
        param(ctx, 'itemId'),
        body.waiver_code,
      ),
    ),
  };
}

type MutationHandler = Extract<AdminRouteHandler, { kind: 'MUTATION' }>;

/** A mutation without a step-up: its body is parsed by `schema` (a strict object) and `work` receives it typed. */
function mutation<T extends z.ZodType>(
  schema: T,
  work: (
    tx: Parameters<MutationHandler['work']>[0],
    body: z.output<T>,
    ctx: ActionCtx,
  ) => ReturnType<MutationHandler['work']>,
  successStatus?: MutationHandler['successStatus'],
): AdminRouteHandler {
  return {
    kind: 'MUTATION',
    input: schema,
    ...(successStatus === undefined ? {} : { successStatus }),
    work: (tx, body, ctx) => work(tx, body as z.output<T>, ctx),
  };
}
