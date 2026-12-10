import { containsSensitiveText, redactSensitiveText } from '@prometheus/kernel';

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

export type AuditState = Readonly<Record<string, string | number | boolean | null>>;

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
/** A UUID or a SHA-256 hex digest is an opaque identifier, not text: the personal-data detector (which reads digit runs and identifier shapes) must not be asked about it. */
const OPAQUE_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64})$/i;
const holdsPersonalData = (value: string): boolean => !OPAQUE_ID.test(value) && containsSensitiveText(value);
const KEY = /^[a-z][a-z0-9_]{0,47}$/;
const MAX_KEYS = 16;
const MAX_VALUE_CHARS = 128;

function cleanState(label: string, state: AuditState | undefined): AuditState | null {
  if (state === undefined) return null;
  const entries = Object.entries(state);
  if (entries.length > MAX_KEYS) throw new AuditPiiError(`${label}: more than ${MAX_KEYS} keys`);
  for (const [key, value] of entries) {
    if (!KEY.test(key)) throw new AuditPiiError(`${label}: key '${key.slice(0, 20)}' is not a flat enum key`);
    if (typeof value === 'string') {
      if (value.length > MAX_VALUE_CHARS) throw new AuditPiiError(`${label}.${key}: value too long`);
      if (holdsPersonalData(value)) throw new AuditPiiError(`${label}.${key}: value holds personal data`);
    } else if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new AuditPiiError(`${label}.${key}: not a finite number`);
    }
  }
  return state;
}

export function cleanAudit(draft: AuditDraft): CleanAudit {
  if (!CODE.test(draft.action)) throw new AuditPiiError('action is not a code');
  if (!CODE.test(draft.targetType)) throw new AuditPiiError('targetType is not a code');
  if (
    draft.targetId.length === 0 ||
    draft.targetId.length > MAX_VALUE_CHARS ||
    holdsPersonalData(draft.targetId)
  )
    throw new AuditPiiError('targetId is empty, too long or holds personal data');
  // the staff's own note is free text: scrubbed (digit-free tokens), never trusted
  const reason = redactSensitiveText(draft.reason).text.replace(/\s+/g, ' ').trim();
  if (reason.length < 3 || reason.length > 500) throw new AuditPiiError('reason must be 3 to 500 characters');
  return {
    action: draft.action,
    targetType: draft.targetType,
    targetId: draft.targetId,
    before: cleanState('before', draft.before),
    after: cleanState('after', draft.after),
    reason,
  };
}
