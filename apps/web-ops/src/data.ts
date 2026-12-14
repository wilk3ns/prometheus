import { apiPath, type ApiPath } from '@prometheus/api-client';
import type { AdminRole } from '@prometheus/contracts';
import { infiniteQueryOptions, queryOptions } from '@tanstack/preact-query';
import { api } from './api';

/**
 * The ops-api reads this app renders, typed as the server answers them today (apps/core/src/modules/admin: `routes.ts` ME, `intelligence-services.ts`,
 * `growth-services.ts`, `domain/scopes.ts`). These answers are not schemas in `@prometheus/contracts` yet (CONTRACT_GAP C-1 of the M-C1 hand-back):
 * the shapes below mirror the services field for field and nothing here invents a field. Every figure the UI shows is one of these numbers or a
 * sum/ratio of them stated next to it; none is a sample value.
 */

export type Disclosure = 'FULL' | 'K5' | 'K5_NO_PII';

export interface MeView {
  readonly admin_id: string;
  readonly role: AdminRole;
  readonly amr: readonly string[];
  readonly capabilities: readonly string[];
}

export interface WindowAnswer {
  readonly disclosure: Disclosure;
  readonly k_min: 1 | 5;
  readonly window_days: number;
}

export interface FunnelOverviewCell {
  readonly day: string;
  readonly step_key: string;
  readonly suppressed: boolean;
  readonly distinct_actors: number | null;
  readonly events: number | null;
}

export interface WaterfallCell {
  readonly day: string;
  readonly step: number;
  readonly step_key: string;
  readonly suppressed: boolean;
  readonly distinct_actors: number | null;
  readonly retention_from_prev_pct: number | null;
}

export interface WaterfallAnswer extends WindowAnswer {
  readonly view: 'waterfall';
  readonly unmapped_steps: readonly number[];
  readonly cells: readonly WaterfallCell[];
}

export interface DualBuyerCell {
  readonly day: string;
  readonly paid_by_role: string;
  readonly suppressed: boolean;
  readonly paid_orders: number | null;
  readonly gross_eur_cents: number | null;
}

export interface DualBuyerAnswer extends WindowAnswer {
  readonly view: 'dual-buyer';
  readonly cells: readonly DualBuyerCell[];
}

export interface Killer {
  readonly from_step: number;
  readonly to_step: number;
  readonly from_actors: number;
  readonly to_actors: number;
  readonly dropped_actors: number;
  readonly drop_pct: number;
}

export interface KillersAnswer extends WindowAnswer {
  readonly view: 'killers';
  readonly partial: boolean;
  readonly killers: readonly Killer[];
}

export interface Experiment {
  readonly experiment_key: string;
  readonly slot_key: string;
  readonly variants: readonly string[];
  readonly status: 'DRAFT' | 'RUNNING' | 'STOPPED';
  readonly traffic_pct: number;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly stopped_at: string | null;
}

export interface FeedbackCell {
  readonly day: string;
  readonly subject_type: string;
  readonly surface_code: string;
  readonly suppressed: boolean;
  readonly respondents: number | null;
  readonly up_count: number | null;
  readonly down_count: number | null;
  readonly neutral_count: number | null;
}

export interface LookingGlassOverview extends WindowAnswer {
  readonly cells: readonly FeedbackCell[];
}

export interface FeedbackEvent {
  readonly id: string;
  readonly applicant_id: string;
  readonly order_id: string | null;
  readonly respondent_role: string;
  readonly subject_type: string;
  readonly target_id: string;
  readonly surface_code: string;
  readonly sentiment: 'UP' | 'DOWN' | 'NEUTRAL';
  readonly reason_codes: readonly string[];
  /** The scrubbed comment, `[REMOVED]` after a moderation, or `null`. */
  readonly comment: string | null;
  readonly route: string | null;
  readonly prompt_version: string | null;
  readonly loop_resolved_at: string | null;
  readonly created_at: string;
}

export interface StreamAnswer {
  readonly events: readonly FeedbackEvent[];
  readonly next_before: { readonly before_created_at: string; readonly before_id: string } | null;
}

export interface ReplayAnswer {
  readonly event: FeedbackEvent;
  readonly signals: readonly {
    readonly kind: string;
    readonly value: number | null;
    readonly occurred_at: string;
  }[];
}

/** `GET /breakers`: FULL and WIKI_METRICS roles read `state`, STATUS_ONLY roles read `status` (domain/scopes.ts projectBreakers). */
export interface BreakerRow {
  readonly breaker_id: string;
  readonly state?: 'GREEN' | 'YELLOW' | 'RED';
  readonly status?: 'GREEN' | 'DEGRADED' | 'DOWN';
}

export interface BreakersAnswer {
  readonly breakers: readonly BreakerRow[];
}

export const STREAM_FILTERS = ['all', 'down', 'unresolved'] as const;
export type StreamFilter = (typeof STREAM_FILTERS)[number];

export const meQuery = queryOptions({
  queryKey: ['me'] as const,
  queryFn: ({ signal }) => api.get<MeView>(apiPath`/api/v1/admin/me`, { signal }),
  staleTime: 60_000,
});

export const waterfallQuery = (days: number) =>
  queryOptions({
    queryKey: ['observatory', 'waterfall', days] as const,
    queryFn: ({ signal }) =>
      api.get<WaterfallAnswer>(apiPath`/api/v1/admin/observatory/waterfall?days=${days}`, { signal }),
  });

export const dualBuyerQuery = (days: number) =>
  queryOptions({
    queryKey: ['observatory', 'dual-buyer', days] as const,
    queryFn: ({ signal }) =>
      api.get<DualBuyerAnswer>(apiPath`/api/v1/admin/observatory/dual-buyer?days=${days}`, { signal }),
  });

export const killersQuery = (days: number) =>
  queryOptions({
    queryKey: ['observatory', 'killers', days] as const,
    queryFn: ({ signal }) =>
      api.get<KillersAnswer>(apiPath`/api/v1/admin/observatory/killers?days=${days}`, { signal }),
  });

export const experimentsQuery = queryOptions({
  queryKey: ['observatory', 'experiments'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly experiments: readonly Experiment[] }>(apiPath`/api/v1/admin/observatory/experiments`, {
      signal,
    }),
});

export const lookingGlassOverviewQuery = (days: number) =>
  queryOptions({
    queryKey: ['looking-glass', 'overview', days] as const,
    queryFn: ({ signal }) =>
      api.get<LookingGlassOverview>(apiPath`/api/v1/admin/looking-glass/overview?days=${days}`, { signal }),
  });

export const STREAM_PAGE = 50;
export type StreamCursor = StreamAnswer['next_before'];

/**
 * One page of the stream: `sentiment=DOWN` / `unresolved=true` / `subject_type` narrow it ON THE SERVER, and an older page carries the same
 * filters with the server's cursor. The server refuses an empty value, so a filter that is off is left out: one `apiPath` per combination
 * (every value encoded by it).
 */
export function streamPath(filter: StreamFilter, subject: string | null, cursor: StreamCursor): ApiPath {
  const s = subject ?? '';
  const n = STREAM_PAGE;
  if (cursor === null) {
    if (filter === 'down')
      return s === ''
        ? apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&sentiment=${'DOWN'}`
        : apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&sentiment=${'DOWN'}&subject_type=${s}`;
    if (filter === 'unresolved')
      return s === ''
        ? apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&unresolved=${'true'}`
        : apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&unresolved=${'true'}&subject_type=${s}`;
    return s === ''
      ? apiPath`/api/v1/admin/looking-glass/stream?limit=${n}`
      : apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&subject_type=${s}`;
  }
  const at = cursor.before_created_at;
  const id = cursor.before_id;
  if (filter === 'down')
    return s === ''
      ? apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&sentiment=${'DOWN'}&before_created_at=${at}&before_id=${id}`
      : apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&sentiment=${'DOWN'}&subject_type=${s}&before_created_at=${at}&before_id=${id}`;
  if (filter === 'unresolved')
    return s === ''
      ? apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&unresolved=${'true'}&before_created_at=${at}&before_id=${id}`
      : apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&unresolved=${'true'}&subject_type=${s}&before_created_at=${at}&before_id=${id}`;
  return s === ''
    ? apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&before_created_at=${at}&before_id=${id}`
    : apiPath`/api/v1/admin/looking-glass/stream?limit=${n}&subject_type=${s}&before_created_at=${at}&before_id=${id}`;
}

export const streamPagesQuery = (filter: StreamFilter, subject: string | null) =>
  infiniteQueryOptions({
    queryKey: ['looking-glass', 'stream', filter, subject] as const,
    initialPageParam: null as StreamCursor,
    queryFn: ({ pageParam, signal }) =>
      api.get<StreamAnswer>(streamPath(filter, subject, pageParam), { signal }),
    getNextPageParam: (last) => last.next_before,
  });

export const replayQuery = (eventId: string) =>
  queryOptions({
    queryKey: ['looking-glass', 'replay', eventId] as const,
    queryFn: ({ signal }) =>
      api.get<ReplayAnswer>(apiPath`/api/v1/admin/looking-glass/events/${eventId}/replay`, { signal }),
  });

export const breakersQuery = queryOptions({
  queryKey: ['breakers'] as const,
  queryFn: ({ signal }) => api.get<BreakersAnswer>(apiPath`/api/v1/admin/breakers`, { signal }),
});
