import { apiPath, type ApiClient } from '@prometheus/api-client';
import type {
  DismissFeedbackRequest,
  FeedbackEligibilityRequest,
  FeedbackEligibilityResponse,
  ParentFeedbackRequest,
  SubmitFeedbackRequest,
} from '@prometheus/contracts';

/**
 * The `/api/v1/feedback/*` calls the components make (ENG-T6 5.2 `fb`, comm 2026-12-13 U-3). Contracts are types only here, so zod never
 * reaches pay.'s 110 KB bundle; the one response the UI acts on (eligibility) is checked by hand before it is trusted.
 */
export interface WhisperApi {
  eligibility(req: FeedbackEligibilityRequest, signal: AbortSignal): Promise<FeedbackEligibilityResponse>;
  submit(req: SubmitFeedbackRequest): Promise<void>;
  dismiss(req: DismissFeedbackRequest): Promise<void>;
}

/** Narrows an eligibility answer: a prompt is offered only with a signed token of the documented length. */
export function parseEligibility(data: unknown): FeedbackEligibilityResponse {
  const record = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  const prompt = record['prompt'];
  const token =
    typeof prompt === 'object' && prompt !== null ? (prompt as Record<string, unknown>)['token'] : undefined;
  if (record['eligible'] === true && typeof token === 'string' && token.length >= 40 && token.length <= 1024)
    return {
      eligible: true,
      prompt: prompt as FeedbackEligibilityResponse['prompt'],
      suppressed_reason: null,
    };
  return {
    eligible: false,
    prompt: null,
    suppressed_reason: (record['suppressed_reason'] ??
      null) as FeedbackEligibilityResponse['suppressed_reason'],
  };
}

export function whisperApi(client: ApiClient): WhisperApi {
  return {
    eligibility: (req, signal) =>
      client.post(apiPath`/api/v1/feedback/eligibility`, req, { signal, parse: parseEligibility }),
    submit: async (req) => {
      await client.post(apiPath`/api/v1/feedback`, req);
    },
    dismiss: async (req) => {
      await client.post(apiPath`/api/v1/feedback/dismiss`, req);
    },
  };
}

/** The parent's single answer: mints the 15-minute `pm_pfb` cookie from the pay-link token, then spends it. */
export interface ParentPulseApi {
  submit(req: ParentFeedbackRequest): Promise<void>;
}

/**
 * `payToken` reads the pay-link capability from pay.'s closure (ADR-S-T7-13); it is sent in the body of `/feedback/parent/start` only,
 * as on every `pay` route, and never stored or logged here.
 */
export function parentPulseApi(client: ApiClient, payToken: () => string): ParentPulseApi {
  return {
    submit: async (req) => {
      await client.post(apiPath`/api/v1/feedback/parent/start`, { token: payToken() });
      await client.post(apiPath`/api/v1/feedback/parent`, req);
    },
  };
}
