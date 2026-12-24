import { ApiProblemError, apiPath } from '@prometheus/api-client';
import type { ConsentDescriptor, MeView, ProfileCompletionForm, ProfileView } from '@prometheus/contracts';
import { queryOptions, type QueryClient } from '@tanstack/preact-query';
import type { Locale } from './locale';
import { session } from './session/app-session';

/**
 * ADR-S-T7-04: server state lives only in TanStack Query, typed by the `@prometheus/contracts` response schemas (types only: no zod in
 * the browser bundle). Every key starts with the applicant id, so one person's cached answers can never be shown to the next one
 * signed in on the same tab (and the cache is cleared on sign-out besides).
 */

export type { ConsentDescriptor, ProfileView };
/** `GET /api/v1/profile/completion?locale=`: what the Profile Gate must show and bind, in the language it shows. */
export type CompletionForm = ProfileCompletionForm;
/** One row of `GET /api/v1/auth/sessions` (contracts `SessionView`, which exports no inferred type). */
export interface SessionRow {
  readonly id: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly current: boolean;
  readonly user_agent_summary: string | null;
}

const owner = (): string => session.account.value?.applicantId ?? 'anonymous';
/** No account, no request: a screen still mounted for the moment after a sign-out must not ask (and 401) under the anonymous key. */
const signedIn = (): boolean => session.account.value !== null;

/** `GET /applications`: the list the Applications view shows and every write to a checklist invalidates. */
export const applicationsKey = (): readonly unknown[] => [owner(), 'applications'];

export const completionQuery = (shown: Locale) =>
  queryOptions({
    queryKey: [owner(), 'completion', shown] as const,
    enabled: signedIn(),
    queryFn: ({ signal }) =>
      session.api.get<CompletionForm>(apiPath`/api/v1/profile/completion?locale=${shown}`, { signal }),
    staleTime: Infinity,
  });

export const meQuery = () =>
  queryOptions({
    queryKey: [owner(), 'me'] as const,
    enabled: signedIn(),
    queryFn: ({ signal }) => session.api.get<MeView>(apiPath`/api/v1/me`, { signal }),
  });

/**
 * ENG-T8 M-10: PROFILE_COMPLETION_REQUIRED from a quote or an order of a completed profile means an ops correction made the student a minor
 * since the account was read. `GET /me` says so, and the shell then asks for the acknowledgement.
 */
export function recheckAccount(queryClient: QueryClient, error: unknown): void {
  if (error instanceof ApiProblemError && error.code === 'PROFILE_COMPLETION_REQUIRED')
    void queryClient.invalidateQueries({ queryKey: meQuery().queryKey });
}

export const profileQuery = () =>
  queryOptions({
    queryKey: [owner(), 'profile'] as const,
    enabled: signedIn(),
    queryFn: ({ signal }) => session.api.get<ProfileView>(apiPath`/api/v1/profile`, { signal }),
  });

export const sessionsQuery = () =>
  queryOptions({
    queryKey: [owner(), 'sessions'] as const,
    enabled: signedIn(),
    queryFn: ({ signal }) =>
      session.api
        .get<{ sessions: readonly SessionRow[] }>(apiPath`/api/v1/auth/sessions`, { signal })
        .then((body) => body.sessions),
  });
