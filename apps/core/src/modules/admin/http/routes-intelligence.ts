import { ApiError, LoopEscalateInput, LoopResolveInput } from '@prometheus/contracts';
import type { FeedbackLoopService } from '../app/feedback-loop-service.js';
import type { LookingGlassService, ObservatoryService } from '../app/intelligence-services.js';
import type { ActionCtx } from './admin-route-table.js';
import { stepUpHandler, type AdminHandlerPart } from './handler-kit.js';

export interface IntelligenceHandlerDeps {
  readonly lookingGlass: LookingGlassService;
  readonly observatory: ObservatoryService;
  readonly feedbackLoop: FeedbackLoopService;
}

type IntelligenceId =
  | 'LG_OVERVIEW'
  | 'LG_STREAM'
  | 'LG_REPLAY'
  | 'LG_ESCALATE'
  | 'LG_RESOLVE_LOOP'
  | 'FEEDBACK_COMMENT_REDACT'
  | 'OBS_OVERVIEW'
  | 'OBS_WATERFALL'
  | 'OBS_DUAL_BUYER'
  | 'OBS_KILLERS';

const eventId = (ctx: Pick<ActionCtx, 'pathParams'>): string => ctx.pathParams['eventId'] ?? '';

/**
 * M7 Looking Glass and M8 Attention Observatory (ENG-T6 section 6). The reads take their reader from the DISCLOSURE the registration computed from the caller's role (`ctx.disclosure`:
 * a handler never reads a role), the three loop actions run inside the registration's transaction. `FEEDBACK_COMMENT_REDACT` is the only step-up of the group.
 */
export function intelligenceHandlers(d: IntelligenceHandlerDeps): AdminHandlerPart<IntelligenceId> {
  return {
    LG_OVERVIEW: {
      kind: 'READ',
      query: (tx, ctx) => d.lookingGlass.overview(tx, ctx.principal, ctx.disclosure, ctx.query),
    },
    LG_STREAM: { kind: 'READ', query: (tx, ctx) => d.lookingGlass.stream(tx, ctx.query) },
    LG_REPLAY: {
      kind: 'READ',
      query: (tx, ctx) => d.lookingGlass.replay(tx, ctx.pathParams['eventId'] ?? ''),
    },
    LG_ESCALATE: {
      kind: 'MUTATION',
      input: LoopEscalateInput,
      work: (tx, _input, ctx) => d.feedbackLoop.escalate(tx, eventId(ctx)),
    },
    LG_RESOLVE_LOOP: {
      kind: 'MUTATION',
      input: LoopResolveInput,
      work: (tx, input, ctx) =>
        d.feedbackLoop.resolveLoop(
          tx,
          ctx.principal,
          eventId(ctx),
          (input as { note_code: string }).note_code,
        ),
    },
    FEEDBACK_COMMENT_REDACT: stepUpHandler('FEEDBACK_COMMENT_REDACT', (tx, p, ctx) => {
      if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
      return d.feedbackLoop.redactComment(tx, ctx.principal, ctx.stepUp, p);
    }),
    OBS_OVERVIEW: {
      kind: 'READ',
      query: (tx, ctx) => d.observatory.read(tx, 'overview', ctx.disclosure, ctx.query),
    },
    OBS_WATERFALL: {
      kind: 'READ',
      query: (tx, ctx) => d.observatory.read(tx, 'waterfall', ctx.disclosure, ctx.query),
    },
    OBS_DUAL_BUYER: {
      kind: 'READ',
      query: (tx, ctx) => d.observatory.read(tx, 'dual-buyer', ctx.disclosure, ctx.query),
    },
    OBS_KILLERS: {
      kind: 'READ',
      query: (tx, ctx) => d.observatory.read(tx, 'killers', ctx.disclosure, ctx.query),
    },
  };
}
