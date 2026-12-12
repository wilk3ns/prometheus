import { z } from 'zod';

/**
 * The ops-api wire contracts (T6 M-C1, ENG-T6 §6 item 1). The admin plane is a separate process (`aud = 'ops'`); a session is a WebAuthn login
 * (`amr = ['webauthn']`, user verification required) and every sensitive mutation carries a step-up assertion bound to its exact payload.
 */
export const ADMIN_ROLES = [
  'SUPER_ADMIN',
  'OPS_MANAGER',
  'WIKI_EDITOR',
  'STUDENT_SUPPORT',
  'FINANCE_ANALYST',
] as const;
export const AdminRole = z.enum(ADMIN_ROLES);
export type AdminRole = z.infer<typeof AdminRole>;

/** An action type of a step-up (`HUMAN_TAKEOVER`, ...): the same shape the database CHECK enforces on `admin_webauthn_challenge.action_type`. */
export const StepUpActionType = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/);

const Base64Url = z.string().regex(/^[A-Za-z0-9_-]+$/);

/** The browser's `AuthenticationResponseJSON` (WebAuthn L3): what `navigator.credentials.get()` returns, serialised. */
export const WebAuthnAssertion = z.strictObject({
  id: Base64Url.max(1400),
  rawId: Base64Url.max(1400),
  type: z.literal('public-key'),
  response: z.strictObject({
    clientDataJSON: Base64Url.max(4096),
    authenticatorData: Base64Url.max(2048),
    signature: Base64Url.max(1024),
    userHandle: Base64Url.max(256).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
});
export type WebAuthnAssertion = z.infer<typeof WebAuthnAssertion>;

export const AdminLoginVerifyRequest = z.strictObject({ assertion: WebAuthnAssertion });
export type AdminLoginVerifyRequest = z.infer<typeof AdminLoginVerifyRequest>;

/** A step-up payload is a small flat-ish object (an action's own input): at most 8 levels deep and 200 nodes. Walked iteratively, so a hostile nesting cannot overflow the stack. */
export const STEP_UP_PAYLOAD_MAX_DEPTH = 8;
export const STEP_UP_PAYLOAD_MAX_NODES = 200;

function withinPayloadBounds(root: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 1 }];
  let nodes = 0;
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    nodes += 1;
    if (nodes > STEP_UP_PAYLOAD_MAX_NODES || next.depth > STEP_UP_PAYLOAD_MAX_DEPTH) return false;
    if (typeof next.value === 'object' && next.value !== null)
      for (const child of Object.values(next.value)) stack.push({ value: child, depth: next.depth + 1 });
  }
  return true;
}

export const StepUpPayload = z.record(z.string(), z.unknown()).refine(withinPayloadBounds, {
  message: `payload is at most ${STEP_UP_PAYLOAD_MAX_DEPTH} levels deep and ${STEP_UP_PAYLOAD_MAX_NODES} nodes`,
});

export const StepUpOptionsRequest = z.strictObject({
  action_type: StepUpActionType,
  /** The exact payload the admin is about to submit; its canonical-JSON hash is bound into the challenge. */
  payload: StepUpPayload,
});
export type StepUpOptionsRequest = z.infer<typeof StepUpOptionsRequest>;

/** The envelope of every step-up route: the payload (the action's own input) and the assertion that signed its hash. */
export const StepUpEnvelope = z.strictObject({
  payload: StepUpPayload,
  assertion: WebAuthnAssertion,
});
export type StepUpEnvelope = z.infer<typeof StepUpEnvelope>;

export const TAKEOVER_REASON_CODES = [
  'STUDENT_REQUEST',
  'COUNSELOR_ESCALATION',
  'SAFETY_REVIEW',
  'DOCUMENT_ISSUE',
  'PAYMENT_ISSUE',
] as const;

/** The payload of `HUMAN_TAKEOVER`: who, on or off, and why (a reason code, never free text about the student). */
export const TakeoverPayload = z.strictObject({
  applicant_id: z.uuid(),
  active: z.boolean(),
  reason_code: z.enum(TAKEOVER_REASON_CODES),
  /** The staff's own note for the audit log: scrubbed before it is stored. */
  reason: z.string().min(3).max(500),
});
export type TakeoverPayload = z.infer<typeof TakeoverPayload>;

/** The browser's `RegistrationResponseJSON` (what `navigator.credentials.create()` returns, serialised): the input of `ops:admin enroll-finish`. */
export const WebAuthnRegistration = z.strictObject({
  id: Base64Url.max(1400),
  rawId: Base64Url.max(1400),
  type: z.literal('public-key'),
  response: z.strictObject({
    clientDataJSON: Base64Url.max(4096),
    attestationObject: Base64Url.max(8192),
    transports: z.array(z.string().max(16)).max(8).optional(),
  }),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string(), z.unknown()),
});
export type WebAuthnRegistration = z.infer<typeof WebAuthnRegistration>;
