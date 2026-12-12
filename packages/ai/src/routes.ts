import type { AiSubsystem, DataClass, ModelFamily, ModelTier, RouteId } from '@prometheus/contracts';
import type { ModelAdapterPort } from './adapters/types.js';
import { CATALOG } from './catalog.js';

/**
 * Route policy table (ENG-T2 §3). A route fixes what data it may carry, which tiers may serve it (primary,
 * then fallback), its per-call-key USD cap, output bound and deadline. Callers cannot widen any of these.
 */
export interface RouteSpec {
  readonly id: RouteId;
  readonly subsystem: AiSubsystem;
  readonly allowedDataClasses: readonly DataClass[];
  readonly primary: ModelTier;
  readonly fallback: ModelTier | undefined;
  /** Cap on the summed reservations of one `callKey` (`econ.call_budget.cap_usd`). */
  readonly costCapUsd: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  /** GR-AI-009: the caller MUST name the family to exclude (Agent B never shares Agent A's family). */
  readonly requiresExcludeFamily: boolean;
  /** Prompt registry id; `undefined` for embedding routes. */
  readonly promptId: string | undefined;
  /**
   * Hedged routes (TC-19 F-12.7): the leg launched `hedgeAfterMs` after the primary, or at once when the primary fails. It is always of the
   * OTHER family (cross-family by construction). `undefined` = not hedged.
   */
  readonly hedge?: ModelTier;
}

/** The tiers a hedged applicant-data route may be served by: the small tiers only. Pro / Frontier tiers are refused at registration. */
export const HEDGEABLE_TIERS: ReadonlySet<ModelTier> = new Set<ModelTier>(['gg.lite', 'gg.flash', 'oa.mini']);

/** A route that is not allowed to exist: checked once when the module loads, so a bad edit fails every process at import, not at the first call. */
export function assertRegistrable(route: RouteSpec): void {
  if (route.hedge === undefined) return;
  for (const tier of [route.primary, route.hedge]) {
    if (!HEDGEABLE_TIERS.has(tier))
      throw new Error(
        `${route.id}: tier ${tier} is not allowed on a hedged applicant-data route (Pro / Frontier refused)`,
      );
  }
  if (CATALOG[route.primary].family === CATALOG[route.hedge].family)
    throw new Error(`${route.id}: the hedge must be of the other model family`);
  if (route.allowedDataClasses.some((d) => d !== 'APPLICANT_PII'))
    throw new Error(`${route.id}: a hedged route carries applicant data only`);
}

export const ROUTES: Readonly<Record<RouteId, RouteSpec>> = {
  'RTE-wiki.link_healer': {
    id: 'RTE-wiki.link_healer',
    subsystem: 'WIKI_BASELINE',
    allowedDataClasses: ['OFFICIAL_SOURCE_ONLY'],
    primary: 'gg.lite',
    fallback: 'oa.mini',
    costCapUsd: 0.01,
    maxOutputTokens: 512,
    timeoutMs: 30_000,
    requiresExcludeFamily: false,
    promptId: 'wiki.link_healer',
  },
  'RTE-wiki.baseline_extract': {
    id: 'RTE-wiki.baseline_extract',
    subsystem: 'WIKI_BASELINE',
    allowedDataClasses: ['OFFICIAL_SOURCE_ONLY'],
    primary: 'gg.flash',
    fallback: 'oa.mini',
    costCapUsd: 0.03,
    maxOutputTokens: 6_000,
    timeoutMs: 120_000,
    requiresExcludeFamily: false,
    promptId: 'wiki.baseline_extract',
  },
  'RTE-wiki.deep_extract': {
    id: 'RTE-wiki.deep_extract',
    subsystem: 'WIKI_DEEP_VERIFY',
    allowedDataClasses: ['OFFICIAL_SOURCE_ONLY'],
    primary: 'gg.pro',
    fallback: 'oa.flagship',
    costCapUsd: 0.5,
    maxOutputTokens: 12_000,
    timeoutMs: 180_000,
    requiresExcludeFamily: false,
    promptId: 'wiki.deep_extract',
  },
  'RTE-wiki.deep_verify': {
    id: 'RTE-wiki.deep_verify',
    subsystem: 'WIKI_DEEP_VERIFY',
    allowedDataClasses: ['OFFICIAL_SOURCE_ONLY'],
    primary: 'oa.flagship',
    fallback: 'gg.pro',
    costCapUsd: 0.5,
    maxOutputTokens: 6_000,
    timeoutMs: 180_000,
    requiresExcludeFamily: true,
    promptId: 'wiki.deep_verify',
  },
  'RTE-matching.embed': {
    id: 'RTE-matching.embed',
    subsystem: 'MATCHING',
    allowedDataClasses: ['OFFICIAL_SOURCE_ONLY', 'APPLICANT_PII'],
    primary: 'emb',
    fallback: undefined,
    costCapUsd: 0.001,
    maxOutputTokens: 0,
    timeoutMs: 15_000,
    requiresExcludeFamily: false,
    promptId: undefined,
  },
  'RTE-matching.triage': {
    id: 'RTE-matching.triage',
    subsystem: 'MATCHING',
    allowedDataClasses: ['APPLICANT_PII'],
    primary: 'oa.mini',
    fallback: 'gg.flash',
    costCapUsd: 0.005,
    maxOutputTokens: 1_500,
    timeoutMs: 20_000,
    requiresExcludeFamily: false,
    promptId: 'matching.triage',
  },
  // ENG-T3 §4.3: chat intake turn (reply + slot patches) and the post-call transcript fallback extractor.
  // ENG-T4 Q3 / carry-in D2: booked under subsystem INTAKE_CHAT (0005 widens the ledger CHECK).
  // Applicant text is APPLICANT_PII: served only by endpoints on the PII host allowlists (or replay).
  'RTE-intake.chat': {
    id: 'RTE-intake.chat',
    subsystem: 'INTAKE_CHAT',
    allowedDataClasses: ['APPLICANT_PII'],
    primary: 'oa.mini',
    fallback: 'gg.flash',
    costCapUsd: 0.02,
    maxOutputTokens: 800,
    timeoutMs: 20_000,
    requiresExcludeFamily: false,
    promptId: 'intake.chat',
  },
  'RTE-intake.extract_slots': {
    id: 'RTE-intake.extract_slots',
    subsystem: 'INTAKE_CHAT',
    allowedDataClasses: ['APPLICANT_PII'],
    primary: 'oa.mini',
    fallback: 'gg.flash',
    costCapUsd: 0.02,
    maxOutputTokens: 1_200,
    timeoutMs: 30_000,
    requiresExcludeFamily: false,
    promptId: 'intake.extract_slots',
  },
  // ENG-T5 M-C: applicant document vision. Flash / Mini ONLY, APPLICANT_PII only (the router refuses a non-EU endpoint),
  // no tools exist on any route; the prompt receives page rasters and slot metadata, never a name or a date of birth.
  'RTE-doc.vlm': {
    id: 'RTE-doc.vlm',
    subsystem: 'DOC_VLM',
    allowedDataClasses: ['APPLICANT_PII'],
    primary: 'gg.flash',
    fallback: 'oa.mini',
    costCapUsd: 0.025,
    maxOutputTokens: 800,
    timeoutMs: 45_000,
    requiresExcludeFamily: false,
    promptId: 'doc.vlm',
  },
  // ENG-T5 M-C (GR-AI-034): comments on the applicant's own essay. Same tier and data-class constraints.
  'RTE-essay.review': {
    id: 'RTE-essay.review',
    subsystem: 'ESSAY_REVIEW',
    allowedDataClasses: ['APPLICANT_PII'],
    primary: 'gg.flash',
    fallback: 'oa.mini',
    costCapUsd: 0.02,
    maxOutputTokens: 2_000,
    timeoutMs: 60_000,
    requiresExcludeFamily: false,
    promptId: 'essay.review',
  },
  // TC-19 F-12 (T6 M-B1): the counselor turn. Applicant data only; ONE call budget of $0.003 covers the primary, the hedge and one repair.
  // Primary gemini-2.5-flash-lite on Vertex EU, hedge gpt-4.1-mini on Azure OpenAI EU (Data Zone): cross-family by construction.
  'RTE-counselor.answer': {
    id: 'RTE-counselor.answer',
    subsystem: 'COUNSELOR',
    allowedDataClasses: ['APPLICANT_PII'],
    primary: 'gg.lite',
    fallback: undefined,
    hedge: 'oa.mini',
    costCapUsd: 0.003,
    maxOutputTokens: 350,
    timeoutMs: 8_000,
    requiresExcludeFamily: false,
    promptId: 'counselor.answer',
  },
};

for (const route of Object.values(ROUTES)) assertRegistrable(route);

/** The consumer Gemini API: never a valid endpoint for applicant data (ADR-010 rule 6), whatever an adapter claims. */
export const CONSUMER_GEMINI_PROVIDER = 'google-genai';

/** A hedged applicant-data route has a leg whose adapter may not receive applicant data: the process must not boot. */
export class HedgedRouteNotServableError extends Error {
  override readonly name = 'HedgedRouteNotServableError';
}

/**
 * Boot guard (live mode): every leg of every hedged route must be served by an adapter approved for APPLICANT_PII and not the consumer Gemini
 * API. Without it a misconfiguration (`GEMINI_MODE=direct`, a non-EU Azure host) would still start and silently turn every counselor turn into a
 * hedge-only call (about 4.4x the primary price, a `POLICY_DENIED` ledger row per turn, no failover).
 */
export function assertHedgedRoutesServable(adapters: Readonly<Record<ModelFamily, ModelAdapterPort>>): void {
  for (const route of Object.values(ROUTES)) {
    if (route.hedge === undefined) continue;
    for (const [leg, tier] of [
      ['primary', route.primary],
      ['hedge', route.hedge],
    ] as const) {
      const adapter = adapters[CATALOG[tier].family];
      if (!adapter.piiApproved || adapter.provider === CONSUMER_GEMINI_PROVIDER)
        throw new HedgedRouteNotServableError(
          `${route.id}: ${leg} adapter ${adapter.provider} is not approved for APPLICANT_PII`,
        );
    }
  }
}
