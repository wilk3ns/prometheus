import { ApiError } from '@prometheus/contracts';
import { z } from 'zod';
import { FUNNEL_WATERFALL_STEPS } from '../../tel/index.js';
import { buildWaterfall, topKillers, type FunnelWaterfallStep } from '../domain/observatory.js';
import type { AuditDraft } from '../domain/audit.js';
import { FEEDBACK_SUBJECTS_BY_ROLE, type Disclosure } from '../domain/disclosure.js';
import type {
  FeedbackAggregatePort,
  FeedbackStreamPort,
  ObservatoryReadPort,
  StreamEvent,
} from './intelligence-ports.js';
import type { AdminPrincipal, AdminReadTx } from './ports.js';

export const INTELLIGENCE_DEFAULT_DAYS = 30;
/** The materialised views hold 90 days (the feedback view too): a longer window would only ask for what is not there. */
export const INTELLIGENCE_MAX_DAYS = 90;
export const STREAM_DEFAULT_PAGE = 50;
export const STREAM_MAX_PAGE = 100;

const WindowQuery = z.strictObject({
  days: z.coerce.number().int().min(1).max(INTELLIGENCE_MAX_DAYS).default(INTELLIGENCE_DEFAULT_DAYS),
});

const StreamQueryString = z
  .strictObject({
    limit: z.coerce.number().int().min(1).max(STREAM_MAX_PAGE).default(STREAM_DEFAULT_PAGE),
    sentiment: z.enum(['UP', 'DOWN', 'NEUTRAL']).optional(),
    subject_type: z
      .enum([
        'COUNSELOR_REPLY',
        'DOC_VERDICT',
        'ESSAY_REVIEW',
        'BLUEPRINT',
        'MATCH_RESULT',
        'VOICE_INTAKE',
        'CHECKOUT',
        'PARENT_PAY',
      ])
      .optional(),
    unresolved: z.enum(['true']).optional(),
    before_created_at: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/)
      .optional(),
    before_id: z.uuid().optional(),
  })
  .refine(
    (q) => (q.before_created_at === undefined) === (q.before_id === undefined),
    'a cursor is both parts',
  );

/** K_MIN of a disclosure: the rule the answer states about itself (S and O read k >= 1, every other role k >= 5). */
const kMinOf = (disclosure: Disclosure): 1 | 5 => (disclosure === 'FULL' ? 1 : 5);

function parse<T extends z.ZodType>(schema: T, query: Readonly<Record<string, string>>): z.output<T> {
  const parsed = schema.safeParse(query);
  if (!parsed.success) throw new ApiError('VALIDATION_FAILED');
  return parsed.data;
}

const eventView = (e: StreamEvent) => ({
  id: e.id,
  applicant_id: e.applicantId,
  order_id: e.orderId,
  respondent_role: e.respondentRole,
  subject_type: e.subjectType,
  target_id: e.targetId,
  surface_code: e.surfaceCode,
  sentiment: e.sentiment,
  reason_codes: e.reasonCodes,
  comment: e.comment,
  route: e.route,
  prompt_version: e.promptVersion,
  loop_resolved_at: e.loopResolvedAt,
  created_at: e.createdAt,
});

/**
 * M7 reads (ENG-T6 section 6; docs/08 Module 7). The overview reads the K5 view unless the caller's disclosure is FULL: the choice is made HERE from the disclosure the table fixed per
 * role, never from the request, and anything that is not exactly `FULL` takes the K5 reader. The stream and the replay name an applicant and show a comment, so they exist only
 * on the FULL reader (lock L8) and are audited every time.
 */
export class LookingGlassService {
  constructor(
    private readonly k5: FeedbackAggregatePort,
    private readonly full: FeedbackAggregatePort & FeedbackStreamPort,
  ) {}

  async overview(
    tx: AdminReadTx,
    principal: AdminPrincipal,
    disclosure: Disclosure,
    query: Readonly<Record<string, string>>,
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    const { days } = parse(WindowQuery, query);
    const reader = disclosure === 'FULL' ? this.full : this.k5;
    const cells = await reader.cells(tx.scope, { subjects: FEEDBACK_SUBJECTS_BY_ROLE[principal.role], days });
    return {
      result: {
        disclosure,
        k_min: kMinOf(disclosure),
        window_days: days,
        cells: cells.map((c) => ({
          day: c.day,
          subject_type: c.subjectType,
          surface_code: c.surfaceCode,
          suppressed: c.suppressed,
          respondents: c.respondents,
          up_count: c.upCount,
          down_count: c.downCount,
          neutral_count: c.neutralCount,
        })),
      },
      audit: {
        action: 'LOOKING_GLASS_OVERVIEW_READ',
        targetType: 'LOOKING_GLASS',
        targetId: 'VIEW:looking-glass.overview',
        reason: 'unsuppressed feedback aggregates read',
      },
    };
  }

  async stream(
    tx: AdminReadTx,
    query: Readonly<Record<string, string>>,
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    const q = parse(StreamQueryString, query);
    const events = await this.full.stream(tx.scope, {
      limit: q.limit,
      sentiment: q.sentiment,
      subjectType: q.subject_type,
      unresolvedOnly: q.unresolved === 'true',
      before:
        q.before_created_at === undefined || q.before_id === undefined
          ? undefined
          : { createdAt: q.before_created_at, id: q.before_id },
    });
    const last = events[events.length - 1];
    return {
      result: {
        events: events.map(eventView),
        next_before:
          events.length === q.limit && last !== undefined
            ? { before_created_at: last.createdAt, before_id: last.id }
            : null,
      },
      audit: {
        action: 'LOOKING_GLASS_STREAM_READ',
        targetType: 'LOOKING_GLASS',
        targetId: 'VIEW:looking-glass.stream',
        reason: 'raw feedback event stream read',
      },
    };
  }

  async replay(
    tx: AdminReadTx,
    eventIdParam: string,
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    const parsed = z.uuid().safeParse(eventIdParam);
    if (!parsed.success) throw new ApiError('NOT_FOUND');
    const facts = await this.full.replay(tx.scope, parsed.data);
    if (facts === undefined) throw new ApiError('NOT_FOUND');
    return {
      result: {
        event: eventView(facts.event),
        signals: facts.signals.map((s) => ({ kind: s.kind, value: s.value, occurred_at: s.occurredAt })),
      },
      audit: {
        action: 'LOOKING_GLASS_REPLAY_READ',
        targetType: 'FEEDBACK_EVENT',
        targetId: parsed.data,
        reason: 'one feedback event replayed',
      },
    };
  }
}

export const OBSERVATORY_VIEWS = ['overview', 'waterfall', 'dual-buyer', 'killers'] as const;
export type ObservatoryView = (typeof OBSERVATORY_VIEWS)[number];

/**
 * M8 reads (ENG-T6 section 6; docs/08 Module 8; architect PR_ARCH_REVIEW F2). OVERVIEW is the daily funnel (Zone 1), WATERFALL the nine-step drop-off over the same funnel cells (Zone 2),
 * DUAL-BUYER the paid orders by who paid (Zone 3), KILLERS the top six step transitions by actors lost (Zone 3), derived from the exposed funnel cells only. Weekly cohorts and
 * hook-to-revenue are Zone 4 (Phase 1.5) and are not read. The reader is picked from the caller's disclosure exactly as for the Looking Glass, and a FULL read is audited.
 */
export class ObservatoryService {
  constructor(
    private readonly k5: ObservatoryReadPort,
    private readonly full: ObservatoryReadPort,
    private readonly steps: readonly FunnelWaterfallStep[] = FUNNEL_WATERFALL_STEPS,
  ) {}

  async read(
    tx: AdminReadTx,
    view: ObservatoryView,
    disclosure: Disclosure,
    query: Readonly<Record<string, string>>,
  ): Promise<{ readonly result: unknown; readonly audit: AuditDraft }> {
    const { days } = parse(WindowQuery, query);
    const reader = disclosure === 'FULL' ? this.full : this.k5;
    return {
      result: {
        view,
        disclosure,
        k_min: kMinOf(disclosure),
        window_days: days,
        ...(await this.cells(reader, tx, view, days)),
      },
      audit: {
        action: 'OBSERVATORY_READ',
        targetType: 'OBSERVATORY',
        targetId: `VIEW:observatory.${view}`,
        reason: 'unsuppressed observatory aggregates read',
      },
    };
  }

  private async cells(
    reader: ObservatoryReadPort,
    tx: AdminReadTx,
    view: ObservatoryView,
    days: number,
  ): Promise<Record<string, unknown>> {
    switch (view) {
      case 'overview':
        return {
          cells: (await reader.funnel(tx.scope, days)).map((c) => ({
            day: c.day,
            step_key: c.stepKey,
            suppressed: c.suppressed,
            distinct_actors: c.distinctActors,
            events: c.events,
          })),
        };
      case 'waterfall': {
        const waterfall = buildWaterfall(await reader.funnel(tx.scope, days), this.steps);
        return {
          unmapped_steps: waterfall.unmappedOrdinals,
          cells: waterfall.cells.map((c) => ({
            day: c.day,
            step: c.ordinal,
            step_key: c.stepKey,
            suppressed: c.suppressed,
            distinct_actors: c.distinctActors,
            retention_from_prev_pct: c.retentionFromPrevPct,
          })),
        };
      }
      case 'dual-buyer':
        return {
          cells: (await reader.dualBuyer(tx.scope, days)).map((c) => ({
            day: c.day,
            paid_by_role: c.paidByRole,
            suppressed: c.suppressed,
            paid_orders: c.paidOrders,
            gross_eur_cents: c.grossEurCents,
          })),
        };
      case 'killers': {
        const out = topKillers(await reader.funnel(tx.scope, days), this.steps);
        return {
          partial: out.partial,
          killers: out.killers.map((k) => ({
            from_step: k.fromOrdinal,
            to_step: k.toOrdinal,
            from_actors: k.fromActors,
            to_actors: k.toActors,
            dropped_actors: k.droppedActors,
            drop_pct: k.dropPct,
          })),
        };
      }
    }
  }
}
