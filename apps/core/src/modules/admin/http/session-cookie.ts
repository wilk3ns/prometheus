import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AppContext } from '../../../http/context.js';

/**
 * The ops session transport (ADR-S-T7-08): the signed session token lives ONLY in this cookie. `__Host-` pins it to the exact host (Secure, Path=/,
 * no Domain), HttpOnly keeps it from script, Strict keeps it from every cross-site request. The response body never carries it and no
 * `Authorization` header is read.
 */
export const OPS_SESSION_COOKIE = '__Host-ops_session';

export function setOpsSessionCookie(c: AppContext, token: string, expiresAt: Date): void {
  setCookie(c, OPS_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
    expires: expiresAt,
  });
}

export function clearOpsSessionCookie(c: AppContext): void {
  deleteCookie(c, OPS_SESSION_COOKIE, { path: '/', secure: true, httpOnly: true, sameSite: 'Strict' });
}

export function readOpsSessionCookie(c: AppContext): string | undefined {
  return getCookie(c, OPS_SESSION_COOKIE);
}
