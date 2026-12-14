import { apiPath } from '@prometheus/api-client';
import type { AdminRole } from '@prometheus/contracts';
import { queryOptions } from '@tanstack/preact-query';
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

/** The stream's first page: `sentiment=DOWN` or `unresolved=true` narrow it ON THE SERVER, `subject_type` too. */
export const streamQuery = (filter: StreamFilter, subject: string | null) =>
  queryOptions({
    queryKey: ['looking-glass', 'stream', filter, subject] as const,
    queryFn: ({ signal }) => {
      const sentiment = filter === 'down' ? 'DOWN' : '';
      const unresolved = filter === 'unresolved' ? 'true' : '';
      const subjectType = subject ?? '';
      // a query value the server does not accept empty is left out: one path per combination, each built by apiPath (every value encoded)
      const path =
        sentiment !== ''
          ? subjectType !== ''
            ? apiPath`/api/v1/admin/looking-glass/stream?limit=${50}&sentiment=${sentiment}&subject_type=${subjectType}`
            : apiPath`/api/v1/admin/looking-glass/stream?limit=${50}&sentiment=${sentiment}`
          : unresolved !== ''
            ? subjectType !== ''
              ? apiPath`/api/v1/admin/looking-glass/stream?limit=${50}&unresolved=${unresolved}&subject_type=${subjectType}`
              : apiPath`/api/v1/admin/looking-glass/stream?limit=${50}&unresolved=${unresolved}`
            : subjectType !== ''
              ? apiPath`/api/v1/admin/looking-glass/stream?limit=${50}&subject_type=${subjectType}`
              : apiPath`/api/v1/admin/looking-glass/stream?limit=${50}`;
      return api.get<StreamAnswer>(path, { signal });
    },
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
