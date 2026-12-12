import { canonicalJson } from './canonical-json.js';
import { sha256Hex, type Sha256Hex } from './hash.js';

/**
 * The hash arithmetic of an admin step-up (TC-19 F-15), shared by the ops-api and the wiki-curator so there is ONE definition and no drifting copy
 * (architect M-C1 C1 A-3, G8).
 */

/** The hash a step-up challenge is bound to: `sha256(canonical_json(payload))`. */
export const payloadSha256 = (payload: unknown): Sha256Hex => sha256Hex(canonicalJson(payload));

/** The key a challenge is stored under: `sha256` of the challenge BYTES (never the base64url text, never the challenge itself). */
export const challengeSha256 = (challengeB64u: string): Sha256Hex =>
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
