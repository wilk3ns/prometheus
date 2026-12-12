/**
 * The idempotency-key namespaces of `msg.conversation_message.idempotency_key` (UNIQUE, one column for every writer). Each writer owns a prefix, and
 * no student-controlled text can reach another writer's prefix:
 *   `web:in:<applicant>:<Idempotency-Key>`   a student turn on the web          (built by the counselor route from the authenticated applicant)
 *   `tg:in:<update id>`                      a student turn on Telegram        (built from Telegram's own update id)
 *   `out:<inbound key>`                      the AI reply to an inbound turn
 *   `ops:<request id>`                       a STAFF message or staff-written system row (T6 M-C1 namespace; written by the ops-api in M-C2)
 * A staff key is built only here, from a server-generated id, so a student can never pre-claim or collide with a staff row.
 */
export const OPS_KEY_PREFIX = 'ops:';

const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function staffMessageKey(requestId: string): string {
  if (!REQUEST_ID.test(requestId)) throw new RangeError('a staff message key is built from a request UUID');
  return `${OPS_KEY_PREFIX}${requestId}`;
}

/** Whether a key belongs to the staff namespace (a student-side writer must never produce one). */
export const isStaffMessageKey = (key: string): boolean => key.startsWith(OPS_KEY_PREFIX);
