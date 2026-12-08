import { createHmac, timingSafeEqual } from 'node:crypto';
import { MAX_CALLBACK_DATA_BYTES } from './telegram-update.js';

/**
 * Signed `callback_query.data` (TC-19 F-32 / F-26). An inline-keyboard tap carries `<action>:<payload>:<expiry>:<mac>`. The whole string is
 * at most 64 bytes (Telegram's limit): 12 + 1 + 23 + 1 + 4 + 1 + 22.
 *
 * Canonical encoding (MA2-C1 carry): the MAC is the first 16 bytes of HMAC-SHA256 over the FIELDS, each as a 4-byte big-endian length followed
 * by its UTF-8 bytes, in the fixed order `tgcb/v1`, applicantId, action, payload, expiry. A length prefix makes the encoding injective: no
 * choice of field values can make two different tuples hash the same input (a delimiter would need the fields to be delimiter-free).
 * The applicant id is in the MAC but not in the data, so a button is bound to the applicant it was sent to: a forwarded message, a replayed
 * value or a hand-built one is refused.
 *
 * Replay bound: `expiry` is in the MAC and counts whole hours since the epoch in base 36 (4 characters, good until the year 2160). A tap
 * after it is refused, so a stolen or leaked button dies on its own. Inside the window a replay re-runs the action: every action
 * registered here must therefore be idempotent (the reminder mute is).
 *
 * `action` is a short lower-case token and `payload` is URL-safe text (an id, a short code); both are chosen by the sender, never by the user.
 */
const MAC_BYTES = 16;
const MAC_CHARS = 22; // base64url of 16 bytes, no padding
const EXPIRY_CHARS = 4;
const HOUR_MS = 3_600_000;
const TOKEN = /^[a-z0-9_]{1,12}$/;
const PAYLOAD = /^[A-Za-z0-9_-]{0,23}$/;
const EXPIRY = /^[0-9a-z]{4}$/;

const field = (value: string): Buffer => {
  const body = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
};

const macOf = (key: Buffer, applicantId: string, action: string, payload: string, expiry: string): Buffer =>
  createHmac('sha256', key)
    .update(Buffer.concat(['tgcb/v1', applicantId, action, payload, expiry].map(field)))
    .digest()
    .subarray(0, MAC_BYTES);

/** The hour (since the epoch) a tap at `at` is still valid in; the expiry is whole hours, rounded UP. */
const expiryOf = (expiresAt: Date): string =>
  Math.ceil(expiresAt.getTime() / HOUR_MS)
    .toString(36)
    .padStart(EXPIRY_CHARS, '0');

export function signCallbackData(
  key: Buffer,
  applicantId: string,
  action: string,
  payload: string,
  expiresAt: Date,
): string {
  if (!TOKEN.test(action)) throw new RangeError('callback action must be 1..12 of [a-z0-9_]');
  if (!PAYLOAD.test(payload)) throw new RangeError('callback payload must be at most 23 of [A-Za-z0-9_-]');
  const expiry = expiryOf(expiresAt);
  if (!EXPIRY.test(expiry) || expiry.length !== EXPIRY_CHARS)
    throw new RangeError('callback expiry is outside the encodable range');
  const data = `${action}:${payload}:${expiry}:${macOf(key, applicantId, action, payload, expiry).toString('base64url')}`;
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES)
    throw new RangeError('callback data exceeds 64 bytes');
  return data;
}

export interface VerifiedCallback {
  readonly action: string;
  readonly payload: string;
}

/** `undefined` for anything that is not exactly what `signCallbackData` made for THIS applicant, or whose expiry has passed at `now`. */
export function verifyCallbackData(
  key: Buffer,
  applicantId: string,
  data: string,
  now: Date,
): VerifiedCallback | undefined {
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) return undefined;
  const parts = data.split(':');
  if (parts.length !== 4) return undefined;
  const [action = '', payload = '', expiry = '', mac = ''] = parts;
  if (!TOKEN.test(action) || !PAYLOAD.test(payload) || !EXPIRY.test(expiry) || mac.length !== MAC_CHARS)
    return undefined;
  const given = Buffer.from(mac, 'base64url');
  const expected = macOf(key, applicantId, action, payload, expiry);
  if (given.length !== MAC_BYTES || !timingSafeEqual(given, expected)) return undefined;
  if (Number.parseInt(expiry, 36) < Math.floor(now.getTime() / HOUR_MS)) return undefined;
  return { action, payload };
}
