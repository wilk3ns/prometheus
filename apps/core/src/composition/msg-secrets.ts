import type { SecretsPort } from '@prometheus/infra-ports';

/** A secret that is empty, too short, or a placeholder: the msg wiring (and so the boot) refuses it instead of signing with a guessable key. */
export class WeakSecretError extends Error {
  override readonly name = 'WeakSecretError';
  constructor(secret: string, why: string) {
    super(`${secret}: ${why}; regenerate the key`);
  }
}

export const MIN_KEY_BYTES = 32;
export const MIN_WEBHOOK_SECRET_BYTES = 24;
const MIN_DISTINCT_BYTES = 8;
const WORDS = /change.?me|placeholder|dummy|example|replace|secret|password|fixme|your.?key/i;

const isPrintableAscii = (key: Buffer): boolean => key.every((b) => b >= 0x20 && b <= 0x7e);
const isAscendingRun = (key: Buffer): boolean =>
  key.every((b, i) => i === 0 || b === ((key[i - 1] ?? 0) + 1) % 256);

/**
 * The strength check of one decoded key. A key out of a CSPRNG is never short, never made of fewer than eight distinct bytes (this covers
 * a single repeated byte and any short repeating block), never a run of ascending bytes and never 32 printable ASCII characters (a typed
 * phrase); `raw` is also refused when it spells a placeholder word.
 */
export function assertStrongKey(name: string, raw: string, key: Buffer, minBytes: number): Buffer {
  if (key.length < minBytes)
    throw new WeakSecretError(name, `needs at least ${minBytes} bytes, got ${key.length}`);
  if (WORDS.test(raw)) throw new WeakSecretError(name, 'is a placeholder');
  if (new Set(key).size < MIN_DISTINCT_BYTES) throw new WeakSecretError(name, 'is a repeated pattern');
  if (isAscendingRun(key)) throw new WeakSecretError(name, 'is a sequence');
  if (isPrintableAscii(key)) throw new WeakSecretError(name, 'is typed text, not key material');
  return key;
}

const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const HEX = /^[0-9a-fA-F]*$/;

function decode(
  name: string,
  raw: string,
  alphabet: RegExp,
  encoding: 'base64url' | 'base64' | 'hex',
): Buffer {
  if (!alphabet.test(raw)) throw new WeakSecretError(name, `is not ${encoding}`);
  return Buffer.from(raw, encoding);
}

export interface MsgSecrets {
  /** HMAC key of the recipient identifier (outbox matching, suppression list). */
  readonly recipientHmacKey: Buffer;
  /** AES-256-GCM key (exactly 32 bytes) sealing GUARDIAN / PAYER addresses. */
  readonly recipientSealKey: Buffer;
  /** Key of the stateless one-click unsubscribe token. */
  readonly unsubscribeKey: Buffer;
  /** The Svix signing secret of the Resend webhook, as Resend shows it (`whsec_<base64>`). */
  readonly resendWebhookSecret: string;
  /** Key of the compliance keyed digests (`FieldDigester`), as stored (base64url text; the digester keys HMAC with that text). */
  readonly complianceDigestKey: string;
}

/** Reads and validates every secret the msg module signs, seals or verifies with. Fails closed on the first weak one. */
export async function readMsgSecrets(secrets: SecretsPort): Promise<MsgSecrets> {
  const get = async (name: string): Promise<string> => (await secrets.getSecret(name)).trim();
  const hmacRaw = await get('msg_recipient_hmac_key');
  const sealRaw = await get('msg_recipient_seal_key_1');
  const unsubRaw = await get('unsubscribe_token_key');
  const whsecRaw = await get('resend_webhook_secret');
  const digestRaw = await get('compliance_digest_key');
  const whsec = whsecRaw.startsWith('whsec_') ? whsecRaw.slice('whsec_'.length) : whsecRaw;
  const seal = assertStrongKey(
    'msg_recipient_seal_key_1',
    sealRaw,
    decode('msg_recipient_seal_key_1', sealRaw, HEX, 'hex'),
    MIN_KEY_BYTES,
  );
  if (seal.length !== MIN_KEY_BYTES)
    throw new WeakSecretError('msg_recipient_seal_key_1', `needs exactly ${MIN_KEY_BYTES} bytes`);
  assertStrongKey(
    'resend_webhook_secret',
    whsec,
    decode('resend_webhook_secret', whsec, BASE64, 'base64'),
    MIN_WEBHOOK_SECRET_BYTES,
  );
  assertStrongKey(
    'compliance_digest_key',
    digestRaw,
    decode('compliance_digest_key', digestRaw, BASE64URL, 'base64url'),
    MIN_KEY_BYTES,
  );
  return {
    recipientHmacKey: assertStrongKey(
      'msg_recipient_hmac_key',
      hmacRaw,
      decode('msg_recipient_hmac_key', hmacRaw, BASE64URL, 'base64url'),
      MIN_KEY_BYTES,
    ),
    recipientSealKey: seal,
    unsubscribeKey: assertStrongKey(
      'unsubscribe_token_key',
      unsubRaw,
      decode('unsubscribe_token_key', unsubRaw, BASE64URL, 'base64url'),
      MIN_KEY_BYTES,
    ),
    resendWebhookSecret: whsecRaw,
    complianceDigestKey: digestRaw,
  };
}
