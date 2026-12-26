import { createHash } from 'node:crypto';
import { ApiError } from '@prometheus/contracts';
import type { AppMiddleware, ReplayHydrate, ReplayView } from '../../../http/context.js';
import { problemResponse } from '../../../http/problem.js';
import type { AccessTokenPort, AuthState, IdempotencyStore, IdentityStore } from '../app/ports.js';

/**
 * Identity guards for the route table:
 *  - `authenticate`: Bearer ES256 access token (aud=app) + a LIVE session row (not revoked, applicant exists), so
 *    logout, family revocation and U-2 deletion take effect immediately, not after the 15-minute expiry;
 *  - `requireCompletedProfile`: 403 PROFILE_COMPLETION_REQUIRED (`detail: '/profile/completion'`) while
 *    `profile_completed_at IS NULL` (runs before any body parsing or DB write of the handler);
 *  - `idempotency`: `Idempotency-Key: <uuid>`, 24 h replay of 2xx outcomes, 409 IDEMPOTENCY_KEY_REUSED on a
 *    different method/path/body under the same key (a route may name credential members its hash leaves out). MEDIUM-3: only the route's non-sensitive `replayView` and a
 *    SHA-256 of the full response are stored; a replay returns that view (header `idempotent-replayed: redacted`).
 */
async function liveAuthState(
  tokens: AccessTokenPort,
  store: IdentityStore,
  header: string | undefined,
): Promise<AuthState | undefined> {
  const match = header === undefined ? null : /^Bearer ([A-Za-z0-9._-]{20,4096})$/.exec(header);
  const claims = match?.[1] === undefined ? undefined : await tokens.verify(match[1]);
  return claims === undefined ? undefined : store.findAuthState(claims.applicantId, claims.sessionId);
}

/**
 * The applicant behind an `Authorization` header, or `undefined` for a missing, malformed, expired or revoked token: the one reading of a bearer
 * token for routes that serve signed-in AND anonymous callers (public telemetry). The same verification and live-session check as `authenticate`.
 */
export function optionalApplicant(
  tokens: AccessTokenPort,
  store: IdentityStore,
): (authorization: string | undefined) => Promise<string | undefined> {
  return async (authorization) => (await liveAuthState(tokens, store, authorization))?.applicantId;
}

export function authenticate(tokens: AccessTokenPort, store: IdentityStore): AppMiddleware {
  return async (c, next) => {
    const state = await liveAuthState(tokens, store, c.req.header('authorization'));
    if (state === undefined) return problemResponse(c, new ApiError('UNAUTHENTICATED'));
    c.set('auth', {
      applicantId: state.applicantId,
      sessionId: state.sessionId,
      profileCompleted: state.profileCompletedAt !== null,
    });
    await next();
    return undefined;
  };
}

export const requireCompletedProfile: AppMiddleware = async (c, next) => {
  const auth = c.get('auth');
  if (auth === undefined) return problemResponse(c, new ApiError('UNAUTHENTICATED'));
  if (!auth.profileCompleted) {
    return problemResponse(c, new ApiError('PROFILE_COMPLETION_REQUIRED', '/profile/completion'));
  }
  await next();
  return undefined;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function withoutMembers(rawBody: string, members: readonly string[]): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return rawBody;
  return JSON.stringify(Object.fromEntries(Object.entries(parsed).filter(([k]) => !members.includes(k))));
}

/** What makes two requests under one key the same request: method, path and the raw body, without the route's credential members if it has any. */
export function requestSha256Of(
  method: string,
  path: string,
  rawBody: string,
  credentialFields: readonly string[] | undefined,
): string {
  return createHash('sha256')
    .update(`${method} ${path}\n`)
    .update(credentialFields === undefined ? rawBody : withoutMembers(rawBody, credentialFields))
    .digest('hex');
}

export const idempotency =
  (store: IdempotencyStore) =>
  (
    replayView: ReplayView | undefined,
    hydrate?: ReplayHydrate,
    credentialFields?: readonly string[],
  ): AppMiddleware => {
    return async (c, next) => {
      const auth = c.get('auth');
      if (auth === undefined) return problemResponse(c, new ApiError('UNAUTHENTICATED'));
      const key = c.req.header('idempotency-key');
      if (key === undefined || !UUID.test(key)) {
        return problemResponse(
          c,
          new ApiError('VALIDATION_FAILED', 'Idempotency-Key header (UUID) is required', {
            fieldErrors: [{ path: 'header.Idempotency-Key', message: 'required UUID' }],
          }),
        );
      }
      const route = c.get('routeKey');
      const requestSha256 = requestSha256Of(c.req.method, c.req.path, await c.req.text(), credentialFields);
      const begin = await store.begin(auth.applicantId, route, key.toLowerCase(), requestSha256);
      switch (begin.kind) {
        case 'MISMATCH':
          return problemResponse(c, new ApiError('IDEMPOTENCY_KEY_REUSED'));
        case 'IN_PROGRESS':
          return problemResponse(
            c,
            new ApiError('STATE_CONFLICT', 'a request with this Idempotency-Key is in flight'),
          );
        case 'REPLAY': {
          const stored = begin.body as { replay?: unknown } | null;
          if (stored?.replay === null || stored?.replay === undefined) {
            return problemResponse(
              c,
              new ApiError(
                'STATE_CONFLICT',
                'this request already succeeded; its response is not replayable',
              ),
            );
          }
          const view = stored.replay as Record<string, unknown>;
          const body = hydrate === undefined ? view : await hydrate(c, view);
          return c.json(body, begin.status as 200, { 'idempotent-replayed': 'redacted' });
        }
        case 'NEW':
          break;
      }
      try {
        await next();
      } catch (error) {
        await store.abandon(auth.applicantId, route, key.toLowerCase());
        throw error;
      }
      const res = c.res;
      // only successful outcomes are replayed; errors release the key so a corrected retry can proceed
      if (res.status < 200 || res.status >= 300) {
        await store.abandon(auth.applicantId, route, key.toLowerCase());
        return undefined;
      }
      const raw = await res.clone().text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      const replay =
        replayView !== undefined && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
          ? replayView(parsed as Record<string, unknown>)
          : null;
      const sha256 = createHash('sha256').update(raw).digest('hex');
      await store.finish(auth.applicantId, route, key.toLowerCase(), res.status, { sha256, replay });
      return undefined;
    };
  };
