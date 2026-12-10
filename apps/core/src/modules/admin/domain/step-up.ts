import { canonicalJson, sha256Hex } from '@prometheus/kernel';

/** ENG-T6 section 6 item 1: a step-up challenge lives at most 120 s (the database CHECK `chk_challenge_step_up_shape` says the same). */
export const STEP_UP_TTL_SECONDS = 120;
/** A LOGIN challenge lives at most 300 s (`chk_challenge_login_ttl`). */
export const LOGIN_CHALLENGE_TTL_SECONDS = 300;
/** An admin session never outlives 12 h (`admin_session.expires_at` CHECK); 8 h is a working day. */
export const ADMIN_SESSION_TTL_SECONDS = 8 * 3600;

/** The hash a step-up challenge is bound to: `sha256(canonical_json(payload))`. */
export const payloadSha256 = (payload: unknown): string => sha256Hex(canonicalJson(payload));

/** The key a challenge is stored under: `sha256` of the challenge BYTES (never the base64url text, never the challenge itself). */
export const challengeSha256 = (challengeB64u: string): string =>
  sha256Hex(Buffer.from(challengeB64u, 'base64url'));

/** The challenge the client signed, read out of `clientDataJSON`; `undefined` when it is not a WebAuthn client data object. */
export function clientChallengeOf(clientDataJsonB64u: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(clientDataJsonB64u, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const challenge = (parsed as { challenge?: unknown }).challenge;
    return typeof challenge === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(challenge) ? challenge : undefined;
  } catch {
    return undefined;
  }
}
