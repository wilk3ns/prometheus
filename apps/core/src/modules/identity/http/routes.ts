import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import {
  AccountConsentsRequest,
  ApiError,
  DeleteAccountRequest,
  EmailStartRequest,
  EmailVerifyRequest,
  Locale,
  MinorNoticeAckRequest,
  NonceRequest,
  OidcSignInRequest,
  PrivacyPatchRequest,
  ProfileCompletionForm,
  ProfileCompletionRequest,
  ProfileView,
  ProfileUpdateRequest,
  RefreshRequest,
} from '@prometheus/contracts';
import { pathId, readBody, readQuery } from '../../../http/body.js';
import { requireExactOrigin } from '../../../http/origin.js';
import { principal, replayPick, type AppContext, type RouteSpec } from '../../../http/context.js';
import type { AuthService, IssuedSession, RequestContext } from '../app/auth-service.js';
import type { ProfileService } from '../app/profile-service.js';

/**
 * `/api/v1/auth/*`, `/api/v1/profile*`, `/api/v1/account*` (ENG-T3 §3).
 * The refresh cookie (ADR-S-T7-07): `__Host-` pins it to the exact host (Secure, Path=/, no Domain), HttpOnly keeps it from script, SameSite=Strict
 * from every cross-site request. A browser (a request carrying `Origin`) never sees the token in JSON.
 */
export const REFRESH_COOKIE = '__Host-prom_rt';

function requestContext(c: AppContext): RequestContext {
  return { ip: c.get('clientIp'), userAgent: c.req.header('user-agent') };
}

function sessionResponse(c: AppContext, issued: IssuedSession): Response {
  setCookie(c, REFRESH_COOKIE, issued.refreshToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
    expires: issued.refreshExpiresAt,
  });
  c.header('cache-control', 'no-store');
  const { access_token, token_type, expires_in, applicant_id, profile_completed } = issued.tokens;
  return c.json(
    c.req.header('origin') === undefined
      ? issued.tokens
      : { access_token, token_type, expires_in, applicant_id, profile_completed },
    200,
  );
}

function clearRefreshCookie(c: AppContext): void {
  deleteCookie(c, REFRESH_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict' });
}

/**
 * The session cookie is a browser's credential: a request that carries an `Origin`, or the cookie itself, must come from an allowed origin
 * (exact match). A pure-API client (no `Origin`, no cookie) presents its token in the body or header and is not a CSRF vector.
 */
function guardSessionOrigin(c: AppContext, allowedOrigins: readonly string[]): void {
  if (c.req.header('origin') !== undefined || getCookie(c, REFRESH_COOKIE) !== undefined)
    requireExactOrigin(c, allowedOrigins);
}

/** Refresh token from the HttpOnly cookie, or the JSON / header fallback for pure-API clients (ENG-T3 §3.1). */
async function presentedRefreshToken(c: AppContext): Promise<string | undefined> {
  const header = c.req.header('x-refresh-token');
  const text = await c.req.text();
  let fromBody: string | undefined;
  if (text.trim() !== '') {
    const parsed = RefreshRequest.safeParse(JSON.parse(text) as unknown);
    if (!parsed.success) throw new ApiError('VALIDATION_FAILED', 'unexpected refresh body');
    fromBody = parsed.data.refresh_token;
  }
  return fromBody ?? header ?? getCookie(c, REFRESH_COOKIE);
}

const CompletionQuery = z.strictObject({ locale: Locale.optional() });

/**
 * Told after every SIGN-IN (not a refresh): which applicant signed in and which anonymous analytics session (header `x-analytics-session`) the
 * browser had before. Best effort: it can never fail a sign-in.
 */
export type SignedInHook = (applicantId: string, analyticsSessionId: string | undefined) => Promise<void>;

export function identityRoutes(
  auth: AuthService,
  profile: ProfileService,
  /** The exact origins a refresh / logout may come from (the student app). */
  allowedOrigins: readonly string[],
  onSignedIn?: SignedInHook,
): RouteSpec[] {
  const signedIn = async (c: AppContext, issued: IssuedSession): Promise<Response> => {
    if (onSignedIn !== undefined) {
      try {
        await onSignedIn(issued.tokens.applicant_id, c.req.header('x-analytics-session'));
      } catch {
        // a lost analytics stitch is never a sign-in failure
      }
    }
    return sessionResponse(c, issued);
  };
  return [
    {
      method: 'POST',
      path: '/api/v1/auth/nonce',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, NonceRequest);
        return c.json(await auth.mintNonce(body.provider, requestContext(c)), 201);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/auth/oauth/google',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, OidcSignInRequest);
        return signedIn(
          c,
          await auth.signInWithOidc('GOOGLE', body.id_token, body.turnstile_token, requestContext(c)),
        );
      },
    },
    {
      method: 'POST',
      path: '/api/v1/auth/oauth/apple',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, OidcSignInRequest);
        return signedIn(
          c,
          await auth.signInWithOidc('APPLE', body.id_token, body.turnstile_token, requestContext(c)),
        );
      },
    },
    {
      method: 'POST',
      path: '/api/v1/auth/email/start',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, EmailStartRequest);
        return c.json(
          await auth.startEmail(body.email, body.preferred_language, body.turnstile_token, requestContext(c)),
          202,
        );
      },
    },
    {
      method: 'POST',
      path: '/api/v1/auth/email/verify',
      audience: 'public',
      handler: async (c) => {
        const body = await readBody(c, EmailVerifyRequest);
        const issued =
          'magic_token' in body
            ? await auth.verifyMagicToken(body.magic_token, requestContext(c))
            : await auth.verifyEmailOtp(body.email, body.otp, requestContext(c));
        return signedIn(c, issued);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/auth/refresh',
      audience: 'public',
      handler: async (c) => {
        guardSessionOrigin(c, allowedOrigins);
        let token: string | undefined;
        try {
          token = await presentedRefreshToken(c);
        } catch {
          throw new ApiError('VALIDATION_FAILED', 'body must be JSON');
        }
        try {
          return sessionResponse(c, await auth.refresh(token, requestContext(c)));
        } catch (error) {
          clearRefreshCookie(c);
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: '/api/v1/auth/session',
      audience: 'public',
      handler: async (c) => {
        // a same-origin GET carries no Origin header, so the browser's own `Sec-Fetch-Site: same-origin` stands in for it; any Origin that IS sent must be exact
        const cookie = getCookie(c, REFRESH_COOKIE);
        if (c.req.header('origin') !== undefined) requireExactOrigin(c, allowedOrigins);
        else if (cookie !== undefined && c.req.header('sec-fetch-site') !== 'same-origin')
          throw new ApiError('FORBIDDEN', 'ORIGIN_NOT_ALLOWED');
        c.header('cache-control', 'no-store');
        return c.json({
          signed_in: await auth.isSignedIn(c.req.header('x-refresh-token') ?? cookie, requestContext(c)),
        });
      },
    },
    {
      method: 'POST',
      path: '/api/v1/auth/logout',
      audience: 'public',
      handler: async (c) => {
        guardSessionOrigin(c, allowedOrigins);
        let token: string | undefined;
        try {
          token = await presentedRefreshToken(c);
        } catch {
          throw new ApiError('VALIDATION_FAILED', 'body must be JSON');
        }
        await auth.logout(token);
        clearRefreshCookie(c);
        return c.body(null, 204);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/auth/sessions',
      audience: 'app',
      handler: async (c) => {
        const me = principal(c);
        const sessions = await auth.listSessions(me.applicantId);
        return c.json({
          sessions: sessions.map((s) => ({
            id: s.id,
            created_at: s.createdAt.toISOString(),
            expires_at: s.expiresAt.toISOString(),
            user_agent_summary: s.userAgentSummary,
            current: s.id === me.sessionId,
          })),
        });
      },
    },
    {
      method: 'DELETE',
      path: '/api/v1/auth/sessions/:id',
      audience: 'app',
      handler: async (c) => {
        await auth.revokeSession(principal(c).applicantId, pathId(c, 'id'));
        return c.body(null, 204);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/profile/completion',
      audience: 'app',
      handler: async (c) => {
        const q = readQuery(c, CompletionQuery);
        return c.json(
          ProfileCompletionForm.parse(await profile.completionForm(principal(c).applicantId, q.locale)),
        );
      },
    },
    {
      method: 'PUT',
      path: '/api/v1/profile/completion',
      audience: 'app',
      handler: async (c) => {
        const body = await readBody(c, ProfileCompletionRequest);
        return c.json(ProfileView.parse(await profile.completeProfile(principal(c).applicantId, body)));
      },
    },
    {
      method: 'GET',
      path: '/api/v1/profile',
      audience: 'app',
      handler: async (c) => c.json(ProfileView.parse(await profile.getProfile(principal(c).applicantId))),
    },
    {
      method: 'PUT',
      path: '/api/v1/profile',
      audience: 'app',
      handler: async (c) => {
        const body = await readBody(c, ProfileUpdateRequest);
        return c.json(ProfileView.parse(await profile.updateProfile(principal(c).applicantId, body)));
      },
    },
    {
      method: 'PUT',
      path: '/api/v1/account/consents',
      audience: 'app',
      handler: async (c) => {
        const body = await readBody(c, AccountConsentsRequest);
        return c.json(await profile.updateConsents(principal(c).applicantId, body));
      },
    },
    {
      method: 'GET',
      path: '/api/v1/me',
      audience: 'app',
      handler: async (c) => c.json(await profile.me(principal(c).applicantId)),
    },
    {
      // ENG-T6 5.2: the analytics switch belongs to the person (and is exempt from the Profile Gate, like the consents)
      method: 'PATCH',
      path: '/api/v1/me/privacy',
      audience: 'app',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const body = await readBody(c, PrivacyPatchRequest);
        return c.json(await profile.setAnalyticsOptOut(principal(c).applicantId, body.analytics_opt_out));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/me/minor-notice/ack',
      audience: 'app',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const body = await readBody(c, MinorNoticeAckRequest);
        return c.json(await profile.acknowledgeMinorNotice(principal(c).applicantId, body));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/account/telegram-link',
      audience: 'app',
      idempotent: true,
      // the deep-link token is a bearer secret: only its expiry is replayable
      replayView: replayPick('expires_at'),
      handler: async (c) => c.json(await profile.telegramLink(principal(c).applicantId), 201),
    },
    {
      method: 'GET',
      path: '/api/v1/account/telegram-link',
      audience: 'app',
      handler: async (c) => c.json(await profile.telegramLinkState(principal(c).applicantId)),
    },
    {
      method: 'DELETE',
      path: '/api/v1/account/telegram-link',
      audience: 'app',
      handler: async (c) => c.json(await profile.telegramUnlink(principal(c).applicantId)),
    },
    {
      // U-T4-1: a paused deletion request can be withdrawn in one tap (Idempotency-Key honoured, safe to repeat)
      method: 'POST',
      path: '/api/v1/account/delete-cancel',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('cancelled'),
      handler: async (c) => c.json(await profile.cancelDeletion(principal(c).applicantId)),
    },
    {
      method: 'DELETE',
      path: '/api/v1/account',
      audience: 'app',
      handler: async (c) => {
        await readBody(c, DeleteAccountRequest);
        await profile.deleteAccount(principal(c).applicantId);
        clearRefreshCookie(c);
        return c.body(null, 204);
      },
    },
  ];
}
