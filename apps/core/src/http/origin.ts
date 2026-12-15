import { ApiError } from '@prometheus/contracts';
import type { AppContext } from './context.js';

/**
 * The exact-Origin rule of a cookie-carried session (ADR-S-T7-07/-08). A browser always sends `Origin` on a non-GET request, so a request that
 * carries none, or one that is not byte-equal to an allowed origin (no suffix, no scheme or port variant, no `null`), is refused before any
 * session is read: SameSite=Strict is the first line, this is the second.
 */
export function requireExactOrigin(c: AppContext, allowed: readonly string[]): void {
  const origin = c.req.header('origin');
  if (origin === undefined || !allowed.includes(origin))
    throw new ApiError('FORBIDDEN', 'ORIGIN_NOT_ALLOWED');
}

/** Methods a browser may send without it being a state change. */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);
