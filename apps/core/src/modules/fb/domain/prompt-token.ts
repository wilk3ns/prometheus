import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The signed `_feedback_prompt` (ENG-T6 5.2): a short-lived token the SERVER mints for ONE applicant, ONE subject and ONE surface. Submitting or
 * dismissing feedback needs it, so a client can never name a subject the server did not offer (no IDOR through the body, no feedback on
 * another student's answer, no unsolicited rows). Format `v1.<base64url claims>.<base64url HMAC-SHA256>`. Pure.
 */
export interface PromptClaims {
  readonly applicantId: string;
  readonly subjectType: string;
  readonly targetId: string;
  readonly surfaceCode: string;
  /** Seconds since the epoch. */
  readonly expiresAt: number;
}

/** How long an offered prompt stays valid. */
export const PROMPT_TTL_SECONDS = 30 * 60;

const b64 = (buffer: Buffer): string => buffer.toString('base64url');

function mac(payload: string, key: string): Buffer {
  return createHmac('sha256', key).update(`feedback-prompt:v1.${payload}`).digest();
}

export function signPrompt(claims: PromptClaims, key: string): string {
  const payload = b64(
    Buffer.from(
      JSON.stringify({
        a: claims.applicantId,
        s: claims.subjectType,
        t: claims.targetId,
        c: claims.surfaceCode,
        e: claims.expiresAt,
      }),
    ),
  );
  return `v1.${payload}.${b64(mac(payload, key))}`;
}

/** The claims of a valid, unexpired token; `undefined` for anything else (never a reason: a forger learns nothing). */
export function verifyPrompt(token: string, key: string, nowSeconds: number): PromptClaims | undefined {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined;
  const [, payload = '', given = ''] = parts;
  const expected = mac(payload, key);
  const actual = Buffer.from(given, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Record<string, unknown>;
  if (
    typeof o['a'] !== 'string' ||
    typeof o['s'] !== 'string' ||
    typeof o['t'] !== 'string' ||
    typeof o['c'] !== 'string' ||
    typeof o['e'] !== 'number' ||
    o['e'] <= nowSeconds
  )
    return undefined;
  return {
    applicantId: o['a'],
    subjectType: o['s'],
    targetId: o['t'],
    surfaceCode: o['c'],
    expiresAt: o['e'],
  };
}
