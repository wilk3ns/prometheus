import { createHmac, timingSafeEqual } from 'node:crypto';
import { MAX_CALLBACK_DATA_BYTES } from './telegram-update.js';

/**
 * Signed `callback_query.data` (TC-19 F-32 / F-26). An inline-keyboard tap carries `<action>:<payload>:<mac>`; the mac is the first 16 bytes
 * of HMAC-SHA256 over `applicantId`, the action and the payload, so a button is bound to the applicant it was sent to: a forwarded message,
 * a replayed value or a hand-built one is refused. The whole string is at most 64 bytes (Telegram's limit).
 *
 * `action` is a short lower-case token and `payload` is URL-safe text (an id, a short code); both are chosen by the sender, never by the user.
 */
const MAC_BYTES = 16;
const MAC_CHARS = 22; // base64url of 16 bytes, no padding
const TOKEN = /^[a-z0-9_]{1,12}$/;
const PAYLOAD = /^[A-Za-z0-9_-]{0,28}$/;

const macOf = (key: Buffer, applicantId: string, action: string, payload: string): Buffer =>
  createHmac('sha256', key)
    .update(`tgcb\n${applicantId}\n${action}\n${payload}`)
    .digest()
    .subarray(0, MAC_BYTES);

export function signCallbackData(key: Buffer, applicantId: string, action: string, payload = ''): string {
  if (!TOKEN.test(action)) throw new RangeError('callback action must be 1..12 of [a-z0-9_]');
  if (!PAYLOAD.test(payload)) throw new RangeError('callback payload must be at most 28 of [A-Za-z0-9_-]');
  const data = `${action}:${payload}:${macOf(key, applicantId, action, payload).toString('base64url')}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES)
    throw new RangeError('callback data exceeds 64 bytes');
  return data;
}

export interface VerifiedCallback {
  readonly action: string;
  readonly payload: string;
}

/** `undefined` for anything that is not exactly what `signCallbackData` made for THIS applicant. */
export function verifyCallbackData(
  key: Buffer,
  applicantId: string,
  data: string,
): VerifiedCallback | undefined {
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) return undefined;
  const parts = data.split(':');
  if (parts.length !== 3) return undefined;
  const [action = '', payload = '', mac = ''] = parts;
  if (!TOKEN.test(action) || !PAYLOAD.test(payload) || mac.length !== MAC_CHARS) return undefined;
  const given = Buffer.from(mac, 'base64url');
  const expected = macOf(key, applicantId, action, payload);
  if (given.length !== MAC_BYTES || !timingSafeEqual(given, expected)) return undefined;
  return { action, payload };
}
