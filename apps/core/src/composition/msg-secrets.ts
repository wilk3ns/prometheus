import type { SecretsPort } from '@prometheus/infra-ports';
import { WeakSecretError } from './weak-secret.js';

export const MIN_KEY_BYTES = 32;
export const MIN_WEBHOOK_SECRET_BYTES = 24;
const MIN_DISTINCT_BYTES = 8;
const MIN_DISTINCT_TOKEN_CHARS = 12;
const MAX_TELEGRAM_SECRET_CHARS = 256;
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
/** Telegram's `secret_token` alphabet: A-Z a-z 0-9 _ - exactly (a `=` padding is refused; the length is bounded separately). */
const TELEGRAM_SECRET_TOKEN = /^[A-Za-z0-9_-]*$/;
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
  /** `X-Telegram-Bot-Api-Secret-Token` of the student bot's webhook (`A-Za-z0-9_-`, as Telegram requires). */
  readonly telegramWebhookSecret: string;
  /** Key of the stateless reminder-mute token (F-32). */
  readonly reminderMuteKey: Buffer;
  /** Key of the applicant-bound HMAC on inline-button `callback_data`. */
  readonly telegramCallbackKey: Buffer;
  /** Absent when `TELEGRAM=disabled`: no student bot exists, so no token is read. */
  readonly telegramBotToken: string | undefined;
  /** The SEPARATE send-only ops alert bot (`wireOps` reads the ops chat it writes to). Absent when `OPS_ALERTS=disabled`. */
  readonly opsAlertBotToken: string | undefined;
}

const BOT_TOKEN = /^(\d{6,12}):([A-Za-z0-9_-]{30,64})$/;

/**
 * A Telegram bot token (`<bot id>:<secret>`): the shape, no placeholder word and no repeated pattern in the secret part. Exported
 * because the PRODUCTION adapter composition validates the token it builds the bot from with this very function (a placeholder never ships).
 */
export function assertBotToken(name: string, raw: string): string {
  const match = BOT_TOKEN.exec(raw);
  if (match === null) throw new WeakSecretError(name, 'is not a Telegram bot token (<bot id>:<secret>)');
  if (WORDS.test(raw)) throw new WeakSecretError(name, 'is a placeholder');
  if (new Set(match[2]).size < MIN_DISTINCT_TOKEN_CHARS)
    throw new WeakSecretError(name, 'is a repeated pattern');
  return raw;
}

/**
 * The recipient HMAC key alone, validated exactly as `readMsgSecrets` does. The ops-api needs only this one: a staff message it queues carries the keyed HMAC of the student's
 * chat, the same identifier the core's dispatcher and webhooks match on.
 */
export async function readRecipientHmacKey(secrets: SecretsPort): Promise<Buffer> {
  return strongRecipientHmacKey((await secrets.getSecret('msg_recipient_hmac_key')).trim());
}

const strongRecipientHmacKey = (raw: string): Buffer =>
  assertStrongKey(
    'msg_recipient_hmac_key',
    raw,
    decode('msg_recipient_hmac_key', raw, BASE64URL, 'base64url'),
    MIN_KEY_BYTES,
  );

/** Reads and validates every secret the msg module signs, seals or verifies with. Fails closed on the first weak one. */
export async function readMsgSecrets(
  secrets: SecretsPort,
  /**
   * `telegram: false` (`TELEGRAM=disabled`): the student bot token is neither read nor required. `opsAlerts: false` (`OPS_ALERTS=disabled`): the ops alert bot token is neither read nor
   * required. The two toggles are independent; the "two different bots" check applies when both are on. Everything else the module signs with is validated as ever.
   */
  options: { readonly telegram: boolean; readonly opsAlerts: boolean } = { telegram: true, opsAlerts: true },
): Promise<MsgSecrets> {
  const get = async (name: string): Promise<string> => (await secrets.getSecret(name)).trim();
  const hmacRaw = await get('msg_recipient_hmac_key');
  const sealRaw = await get('msg_recipient_seal_key_1');
  const unsubRaw = await get('unsubscribe_token_key');
  const muteRaw = await get('reminder_mute_key');
  const whsecRaw = await get('resend_webhook_secret');
  const digestRaw = await get('compliance_digest_key');
  const tgWebhookRaw = await get('telegram_webhook_secret');
  const tgCallbackRaw = await get('telegram_callback_hmac_key');
  const tgBotRaw = options.telegram ? await get('telegram_bot_token') : undefined;
  const opsBotRaw = options.opsAlerts ? await get('ops_alert_bot_token') : undefined;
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
  assertStrongKey(
    'telegram_webhook_secret',
    tgWebhookRaw,
    decode('telegram_webhook_secret', tgWebhookRaw, TELEGRAM_SECRET_TOKEN, 'base64url'),
    MIN_KEY_BYTES,
  );
  if (tgWebhookRaw.length > MAX_TELEGRAM_SECRET_CHARS)
    throw new WeakSecretError('telegram_webhook_secret', 'is longer than Telegram accepts');
  const telegramBotToken =
    tgBotRaw === undefined ? undefined : assertBotToken('telegram_bot_token', tgBotRaw);
  const opsAlertBotToken =
    opsBotRaw === undefined ? undefined : assertBotToken('ops_alert_bot_token', opsBotRaw);
  // the ops alert bot is a DIFFERENT bot: a student-facing token must never be the one that writes to the ops chat
  if (opsAlertBotToken !== undefined && opsAlertBotToken === telegramBotToken)
    throw new WeakSecretError('ops_alert_bot_token', 'must be a different bot than telegram_bot_token');
  return {
    telegramWebhookSecret: tgWebhookRaw,
    telegramCallbackKey: assertStrongKey(
      'telegram_callback_hmac_key',
      tgCallbackRaw,
      decode('telegram_callback_hmac_key', tgCallbackRaw, BASE64URL, 'base64url'),
      MIN_KEY_BYTES,
    ),
    telegramBotToken,
    opsAlertBotToken,
    recipientHmacKey: strongRecipientHmacKey(hmacRaw),
    recipientSealKey: seal,
    unsubscribeKey: assertStrongKey(
      'unsubscribe_token_key',
      unsubRaw,
      decode('unsubscribe_token_key', unsubRaw, BASE64URL, 'base64url'),
      MIN_KEY_BYTES,
    ),
    reminderMuteKey: assertStrongKey(
      'reminder_mute_key',
      muteRaw,
      decode('reminder_mute_key', muteRaw, BASE64URL, 'base64url'),
      MIN_KEY_BYTES,
    ),
    resendWebhookSecret: whsecRaw,
    complianceDigestKey: digestRaw,
  };
}
