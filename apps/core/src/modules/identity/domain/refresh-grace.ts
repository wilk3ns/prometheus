/**
 * ADR-S-T7-24 (H-1 residual): the narrow grace that lets a page reload which lost the refresh response (the old token is still
 * in its cookie) rotate once more instead of revoking the family. Pure: the store reads the facts in one transaction under a lock
 * on the whole family, this module decides.
 *
 * A presented token that was already replaced is ELIGIBLE only when ALL hold; anything else is a reuse and revokes the family:
 *   - the token is the immediate predecessor of the family head (the head is its direct replacement) and the head is neither rotated nor revoked,
 *   - it was replaced no more than `GRACE_WINDOW_MS` ago (server clock),
 *   - the caller has the head's client fingerprint (user-agent summary and IP hash),
 *   - this predecessor has not spent its grace, and the family has spent fewer than `GRACE_MAX_PER_FAMILY_24H` in 24 hours,
 *   - the token was not itself revoked (a token superseded by a grace is revoked for good).
 */
export const GRACE_WINDOW_MS = 10_000;
export const GRACE_MAX_PER_FAMILY_24H = 3;
/** The revoke reason of a head that a grace replaced; such a token presented again is a reuse. */
export const GRACE_SUPERSEDED = 'GRACE_SUPERSEDED';

export type ReuseCause =
  | 'REVOKED_TOKEN'
  | 'SUPERSEDED_TOKEN'
  | 'GRACE_DISABLED'
  | 'GRACE_EXPIRED'
  | 'NOT_PREDECESSOR'
  | 'HEAD_ROTATED'
  | 'CLIENT_MISMATCH'
  | 'GRACE_ALREADY_USED'
  | 'GRACE_FAMILY_CAP';

/** What the store read about a token that was already replaced. */
export interface GraceFacts {
  readonly windowMs: number;
  /** `now - replaced_at` on the server clock; null when the replacement instant was never recorded. */
  readonly elapsedMs: number | null;
  /** The replacement exists in the family. */
  readonly headFound: boolean;
  /** The replacement is the family head: not itself replaced, not revoked. */
  readonly headLive: boolean;
  readonly clientMatchesHead: boolean;
  readonly graceAlreadyUsed: boolean;
  readonly gracesInFamilyLast24h: number;
}

export type GraceVerdict = { readonly ok: true } | { readonly ok: false; readonly cause: ReuseCause };

export function graceVerdict(f: GraceFacts): GraceVerdict {
  if (f.windowMs <= 0) return { ok: false, cause: 'GRACE_DISABLED' };
  if (!f.headFound) return { ok: false, cause: 'NOT_PREDECESSOR' };
  if (!f.headLive) return { ok: false, cause: 'HEAD_ROTATED' };
  if (f.elapsedMs === null || f.elapsedMs > f.windowMs) return { ok: false, cause: 'GRACE_EXPIRED' };
  if (!f.clientMatchesHead) return { ok: false, cause: 'CLIENT_MISMATCH' };
  if (f.graceAlreadyUsed) return { ok: false, cause: 'GRACE_ALREADY_USED' };
  if (f.gracesInFamilyLast24h >= GRACE_MAX_PER_FAMILY_24H) return { ok: false, cause: 'GRACE_FAMILY_CAP' };
  return { ok: true };
}
