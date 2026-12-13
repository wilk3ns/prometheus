import { apiPath } from '@prometheus/api-client';
import type { MeView } from '@prometheus/contracts';
import { queryOptions } from '@tanstack/preact-query';
import { session } from './session/app-session';

/**
 * ADR-S-T7-04: server state lives only in TanStack Query. Every key starts with the applicant id, so one person's cached answers can
 * never be shown to the next one signed in on the same tab (and the cache is cleared on sign-out besides).
 */

/** `GET /api/v1/profile` (apps/core identity `profileView`; contracts carry no response schema for it: typed here from the route). */
export interface ProfileView {
  readonly id: string;
  readonly full_name_latin: string | null;
  readonly personal_email: string | null;
  readonly dob: string | null;
  readonly citizenship_country: string | null;
  readonly residence_country: string | null;
  readonly preferred_language: 'az' | 'ru' | 'en';
  readonly profile_completed_at: string | null;
}

export interface SessionRow {
  readonly id: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly current: boolean;
  readonly user_agent_summary: string | null;
}

const owner = (): string => session.account.value?.applicantId ?? 'anonymous';

export const meQuery = () =>
  queryOptions({
    queryKey: [owner(), 'me'] as const,
    queryFn: ({ signal }) => session.api.get<MeView>(apiPath`/api/v1/me`, { signal }),
  });

export const profileQuery = () =>
  queryOptions({
    queryKey: [owner(), 'profile'] as const,
    queryFn: ({ signal }) => session.api.get<ProfileView>(apiPath`/api/v1/profile`, { signal }),
  });

export const sessionsQuery = () =>
  queryOptions({
    queryKey: [owner(), 'sessions'] as const,
    queryFn: ({ signal }) =>
      session.api
        .get<{ sessions: readonly SessionRow[] }>(apiPath`/api/v1/auth/sessions`, { signal })
        .then((body) => body.sessions),
  });
