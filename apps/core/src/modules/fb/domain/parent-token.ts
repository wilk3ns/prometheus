import { createHash, randomBytes } from 'node:crypto';

/** The parent feedback cookie (`pm_pfb`): 256 random bits, kept only as a SHA-256 hash, valid for 15 minutes, used once. */
export const PARENT_COOKIE = 'pm_pfb';
export const PARENT_TOKEN_TTL_SECONDS = 15 * 60;
/** One paid pay link may mint `PARENT_TOKENS_PER_ORDER` tokens per rolling window of this length, counted by creation time (the purge cannot reopen it). */
export const PARENT_TOKEN_WINDOW_SECONDS = 24 * 3600;

export function newParentToken(): { readonly token: string; readonly sha256: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, sha256: parentTokenSha256(token) };
}

export function parentTokenSha256(token: string): string {
  return createHash('sha256').update(`pm_pfb:${token}`).digest('hex');
}

/** A cookie value that cannot be one of ours is refused before the database is asked. */
export const isParentTokenShape = (token: string): boolean => /^[A-Za-z0-9_-]{43}$/.test(token);
