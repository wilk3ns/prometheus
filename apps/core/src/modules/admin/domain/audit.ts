import type {
  ApplicationNoteCode,
  ManualRefundReasonCode,
  STEP_UP_ACTIONS,
  TakeoverPayload,
  WaiverReasonCode,
} from '@prometheus/contracts';
import { containsSensitiveText, redactSensitiveText, type Sha256Hex } from '@prometheus/kernel';
import type { z } from 'zod';

/**
 * What an admin mutation tells the append-only `ops.admin_audit_log` (ENG-T6 section 6 item 1, ZERO PII). The log holds WHO (admin id and role), WHAT
 * (an action and a target), the before/after STATE as flat enums, ids and counts, and WHY (the staff's own note, scrubbed). It never holds a name, an
 * e-mail, a phone, a document value or a free-text quote of a student.
 *
 * A draft that cannot be written clean is a programming error, not a user error: `AuditPiiError` aborts the mutation (its transaction rolls back),
 * so an action never commits without a clean audit row.
 */
export interface AuditDraft {
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly before?: AuditState;
  readonly after?: AuditState;
  readonly reason: string;
}

/** The three steps of a manual-payout resolution (ENG-T4 section 4.4) and the audit action each one writes: the scope of the Finance audit log lists exactly these names. */
export const SETTLEMENT_RESOLVE_STEPS = ['CLAIM', 'SETTLE', 'ABORT_CLAIM', 'RETRY_NOW'] as const;
export type SettlementResolveStep = (typeof SETTLEMENT_RESOLVE_STEPS)[number];
export const settlementAuditAction = (step: SettlementResolveStep): `SETTLEMENT_${SettlementResolveStep}` =>
  `SETTLEMENT_${step}`;

type AuditValue = string | number | boolean | null;
declare const auditStateBrand: unique symbol;

/** Every `*_code` value an audit row may carry: a literal union, so a code is chosen from a closed set at compile time. A mutation that needs a new code adds its union HERE. */
type SettlementPayload = z.output<(typeof STEP_UP_ACTIONS)['SETTLEMENT_RESOLVE']['payload']>;

export type AuditCode =
  | TakeoverPayload['reason_code']
  /** M-7 (review log 2758-2760): the redact handler labels the audit row of a second redaction (action `FEEDBACK_COMMENT_REDACT_REPLAY`), when `fb.fn_redact_comment` returned false. */
  | 'FEEDBACK_COMMENT_REDACT_REPLAY'
  /** The closed reason set of a staff-created refund (`MANUAL_REFUND_REASON_CODES`). */
  | ManualRefundReasonCode
  | 'TEMPLATE_MANUAL'
  | 'TEMPLATE_FAILED_REFUND'
  /** The M3 application actions: a closed note and a closed waiver reason. */
  | ApplicationNoteCode
  /** The precondition an operator's `mark-submitted` stands on (T6 interim for `signoff_consent_log`: the student started the guided hand-over). */
  | 'STUDENT_HANDOVER_STARTED'
  | WaiverReasonCode
  /** The settlement resolution: the note and the resolution are closed enums of the payload, never an operator's sentence. */
  | SettlementPayload['note_code']
  | NonNullable<SettlementPayload['resolution']>;

type CheckedValues<S> = {
  readonly [K in keyof S]: K extends `${string}_sha256`
    ? Sha256Hex | null
    : K extends `${string}_code`
      ? AuditCode | null
      : S[K];
};

/** A before / after state that went through `auditState` (typed by key at compile time) and is read again by `cleanAudit` (checked at run time). */
export type AuditState = Readonly<Record<string, AuditValue>> & { readonly [auditStateBrand]: true };

/**
 * The only constructor of an `AuditState`: a `*_sha256` value must be a `Sha256Hex` (only `sha256Hex(...)` makes one) and a `*_code` value must be an
 * `AuditCode` member (reviewer M-C1 C2 R-2).
 */
export function auditState<const S extends Readonly<Record<string, AuditValue>>>(
  state: S & CheckedValues<S>,
): AuditState {
  // the brand is a compile-time witness only: the object is unchanged
  return state as unknown as AuditState;
}

export interface CleanAudit {
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly before: AuditState | null;
  readonly after: AuditState | null;
  readonly reason: string;
}

export class AuditPiiError extends Error {
  override readonly name = 'AuditPiiError';
}

const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A target that is not a row of a UUID-keyed table but a NAMED setting: a capability of the permission table, a feature flag, a breaker, a promo code (an upper-case code, never a person), an experiment key or a channel-spend cell (`CHANNEL_SPEND:{day}.{channel}.{utm_source}`, 64 characters at most: the API bounds the two free parts) or a NAMED READ SURFACE of the audited M7 / M8 aggregates (`VIEW:looking-glass.overview`: a read that names no row). A closed prefix and a
 * name made of the characters of those names, so it can carry no free text.
 */
const NAMED_TARGET =
  /^(?:ROLE_PERMISSION|FLAG|BREAKER|PROMO|VIEW|EXPERIMENT|CHANNEL_SPEND):[A-Za-z0-9_.*-]{1,64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const ENUM_TOKEN = /^[A-Z][A-Z0-9_]{1,63}$/;
const KEY = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_KEYS = 16;
const MAX_INT = 1_000_000;
/** An amount in euro cents: up to EUR 100 000 (8 digits), so no card number and no 9-digit mobile number can pass as one. */
const MAX_CENTS = 10_000_000;
const MAX_REASON_CHARS = 500;

/**
 * The audit state is an ALLOWLIST typed by key: the NAME of a key says what its value may be, and a value that is not that type is refused. There is
 * no free string anywhere: a value cannot carry a name, an e-mail, a number or a hex-encoded anything past a type that is not meant for it.
 *   `*_id`      a UUID                         `*_sha256`   a SHA-256 digest (64 hex; the only place hex is accepted: a known digest field)
 *   `*_at`      an ISO-8601 UTC instant        `*_code`, `*_status`, `*_state`, `*_kind`, `*_type`, `*_role`, `*_decision`   an enum token
 *   `*_count`, `*_seconds`, `*_days`, `*_version`   an integer from 0 to 1 000 000 (so never a card number)
 *   `*_pct`     an integer from 0 to 100 (a traffic share)
 *   `*_cents`   an integer from 0 to 10 000 000 (an amount in euro cents, up to EUR 100 000: never a card or a phone number)
 * and any key may hold a boolean or `null` (neither can carry text). An enum token is also read by the personal-data detector, because
 * `AZE12345678` is a well-formed token. Every other key is refused: add a suffix HERE, with its type, when a mutation needs a new kind of state.
 */
type ValueCheck = (value: string | number) => boolean;
const isEnumToken: ValueCheck = (v) =>
  typeof v === 'string' && ENUM_TOKEN.test(v) && !containsSensitiveText(v);
const boundedInt =
  (max: number): ValueCheck =>
  (v) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max;
const isString =
  (test: RegExp): ValueCheck =>
  (v) =>
    typeof v === 'string' && test.test(v);

const KEY_TYPES: ReadonlyArray<readonly [suffixes: readonly string[], check: ValueCheck]> = [
  [['_id'], isString(UUID)],
  [['_sha256'], isString(SHA256_HEX)],
  [['_at'], isString(ISO_INSTANT)],
  [['_code', '_status', '_state', '_kind', '_type', '_role', '_decision'], isEnumToken],
  [['_count', '_seconds', '_days', '_version'], boundedInt(MAX_INT)],
  [['_cents'], boundedInt(MAX_CENTS)],
  [['_pct'], boundedInt(100)],
];

function checkFor(key: string): ValueCheck | undefined {
  return KEY_TYPES.find(([suffixes]) => suffixes.some((suffix) => key.endsWith(suffix)))?.[1];
}

function cleanState(label: string, state: AuditState | undefined): AuditState | null {
  if (state === undefined) return null;
  const entries = Object.entries(state);
  if (entries.length > MAX_KEYS) throw new AuditPiiError(`${label}: more than ${MAX_KEYS} keys`);
  for (const [key, value] of entries) {
    if (!KEY.test(key)) throw new AuditPiiError(`${label}: key '${key.slice(0, 20)}' is not a flat enum key`);
    if (value === null || typeof value === 'boolean') continue;
    const check = checkFor(key);
    if (check === undefined)
      throw new AuditPiiError(`${label}.${key}: no value type is allowed for this key`);
    if (!check(value)) throw new AuditPiiError(`${label}.${key}: value is not of the type its key allows`);
  }
  return state;
}

export function cleanAudit(draft: AuditDraft): CleanAudit {
  if (!CODE.test(draft.action)) throw new AuditPiiError('action is not a code');
  if (!CODE.test(draft.targetType)) throw new AuditPiiError('targetType is not a code');
  if (!UUID.test(draft.targetId) && !NAMED_TARGET.test(draft.targetId))
    throw new AuditPiiError(
      'targetId is neither a UUID nor a named setting (ROLE_PERMISSION:, FLAG:, BREAKER:, PROMO:, VIEW:, EXPERIMENT:, CHANNEL_SPEND:)',
    );
  // the staff's own note is free text: scrubbed (digit-free tokens), never trusted
  const reason = redactSensitiveText(draft.reason).text.replace(/\s+/g, ' ').trim();
  if (reason.length < 3 || reason.length > MAX_REASON_CHARS)
    throw new AuditPiiError(`reason must be 3 to ${MAX_REASON_CHARS} characters`);
  return {
    action: draft.action,
    targetType: draft.targetType,
    targetId: draft.targetId,
    before: cleanState('before', draft.before),
    after: cleanState('after', draft.after),
    reason,
  };
}
