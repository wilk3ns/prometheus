/**
 * The pure classifier of a raw Telegram update (TC-19 F-26). An ALLOWLIST, not a deny-list of media kinds: a private-chat message is TEXT
 * only when `text` is a string of at most 4096 characters and EVERY own key of the message belongs to the text allowlist below. Anything else
 * in a private chat (a photo, a document, a voice note, a contact, a poll, a dice, an invoice, a caption-bearing media, a kind Telegram
 * adds next year) is BLOCKED_MEDIA: nothing of it is read, stored or logged. In any other chat it is IGNORED.
 *
 * `reply_to_message` and `quote` are allowed keys but are NEVER read: they can carry the media of an earlier message.
 */
export const MAX_TEXT_CHARS = 4096;
export const MAX_CALLBACK_DATA_BYTES = 64;

/** The keys a plain text message may carry. A key outside this set makes the message BLOCKED_MEDIA. */
const TEXT_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  'message_id',
  'message_thread_id',
  'from',
  'chat',
  'date',
  'edit_date',
  'text',
  'entities',
  'link_preview_options',
  'reply_to_message',
  'quote',
  'forward_origin',
  'is_automatic_forward',
  'has_protected_content',
  'via_bot',
  'reply_markup',
]);

export type ClassifiedUpdate =
  | {
      readonly kind: 'TEXT';
      readonly updateId: number;
      readonly chatId: bigint;
      readonly fromId: bigint;
      readonly messageId: number;
      readonly text: string;
      /** Telegram's UI language of the sender (`from.language_code`), used only to pick a locale for an unlinked chat. */
      readonly languageCode: string | undefined;
    }
  | {
      readonly kind: 'BLOCKED_MEDIA';
      readonly updateId: number;
      readonly chatId: bigint;
      readonly fromId: bigint;
      readonly messageId: number;
      readonly languageCode: string | undefined;
    }
  | {
      readonly kind: 'CALLBACK';
      readonly updateId: number;
      readonly callbackQueryId: string;
      readonly chatId: bigint;
      readonly fromId: bigint;
      readonly data: string;
    }
  | { readonly kind: 'IGNORED' };

const IGNORED: ClassifiedUpdate = { kind: 'IGNORED' };

type Obj = Readonly<Record<string, unknown>>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const safeInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined;

export function classifyUpdate(raw: unknown): ClassifiedUpdate {
  if (!isObj(raw)) return IGNORED;
  const updateId = safeInt(raw['update_id']);
  if (updateId === undefined || updateId < 0) return IGNORED;
  if (isObj(raw['message'])) return classifyMessage(updateId, raw['message'], false);
  if (isObj(raw['edited_message'])) return classifyMessage(updateId, raw['edited_message'], true);
  if (isObj(raw['callback_query'])) return classifyCallback(updateId, raw['callback_query']);
  return IGNORED;
}

function classifyMessage(updateId: number, message: Obj, edited: boolean): ClassifiedUpdate {
  const chat = message['chat'];
  const from = message['from'];
  if (!isObj(chat) || !isObj(from)) return IGNORED;
  const chatId = safeInt(chat['id']);
  const fromId = safeInt(from['id']);
  const messageId = safeInt(message['message_id']);
  if (chatId === undefined || fromId === undefined || messageId === undefined) return IGNORED;
  // only a private chat is ever served; a group, supergroup or channel never gets a reply and nothing of it is kept
  if (chat['type'] !== 'private' || from['is_bot'] === true) return IGNORED;
  const languageCode = typeof from['language_code'] === 'string' ? from['language_code'] : undefined;
  const text = message['text'];
  const isText =
    typeof text === 'string' &&
    text.length <= MAX_TEXT_CHARS &&
    Object.keys(message).every((key) => TEXT_MESSAGE_KEYS.has(key));
  if (!isText)
    return {
      kind: 'BLOCKED_MEDIA',
      updateId,
      chatId: BigInt(chatId),
      fromId: BigInt(fromId),
      messageId,
      languageCode,
    };
  // an EDITED text is never answered again (it would re-run a turn on a message the student already saw answered)
  if (edited) return IGNORED;
  return {
    kind: 'TEXT',
    updateId,
    chatId: BigInt(chatId),
    fromId: BigInt(fromId),
    messageId,
    text,
    languageCode,
  };
}

function classifyCallback(updateId: number, query: Obj): ClassifiedUpdate {
  const id = query['id'];
  const from = query['from'];
  const message = query['message'];
  const data = query['data'];
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return IGNORED;
  if (!isObj(from) || !isObj(message) || !isObj(message['chat'])) return IGNORED;
  const fromId = safeInt(from['id']);
  const chatId = safeInt(message['chat']['id']);
  if (fromId === undefined || chatId === undefined || message['chat']['type'] !== 'private') return IGNORED;
  if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) return IGNORED;
  return {
    kind: 'CALLBACK',
    updateId,
    callbackQueryId: id,
    chatId: BigInt(chatId),
    fromId: BigInt(fromId),
    data,
  };
}

/** The 256-bit link token of the account-link deep link: 32 bytes, base64url, 43 characters. */
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export type TextCommand =
  | { readonly kind: 'START'; readonly token: string | undefined }
  | { readonly kind: 'STOP' }
  | { readonly kind: 'PLAIN' };

/** `STOP`, `/stop`, `DAYANDIR`, `СТОП` withdraw marketing consent; the entries are compared in the folded form `stopCandidate` produces. */
const STOP_WORDS: ReadonlySet<string> = new Set(['stop', 'dayandir', 'стоп']);

const EDGE_NOISE = /^[\p{P}\p{S}\p{Z}\s]+|[\p{P}\p{S}\p{Z}\s]+$/gu;
/** Format characters (zero-width space / joiner, BOM, soft hyphen, BiDi marks): invisible, so a keyboard or a paste can add them anywhere. */
const FORMAT_CHARS = /\p{Cf}/gu;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** `@botname` at the end of a command word: the suffix Telegram appends in a group. Case-insensitive, built from the configured username. */
const botSuffixOf = (botUsername: string): RegExp => new RegExp(`@${escapeRegExp(botUsername)}$`, 'i');

/**
 * The opt-out spelling of a whole message, or `undefined` when it is not one token: NFKC (width and compatibility forms), invisible format
 * characters (Cf) removed wherever they sit, surrounding whitespace, punctuation and symbols (emoji, the `/` of a command) trimmed, the
 * `@botname` suffix of a group-style command dropped, then a case fold that treats the Azerbaijani dotted capital I (U+0130) as `i`; the
 * dotless `ı` is folded to `i` as well, so every spelling of DAYANDIR meets the one list entry.
 */
function stopCandidate(text: string, botSuffix: RegExp): string | undefined {
  const edged = text.normalize('NFKC').replace(FORMAT_CHARS, '').replace(EDGE_NOISE, '');
  if (/[\s\p{Z}]/u.test(edged)) return undefined;
  return edged.replace(botSuffix, '').replace(/İ/g, 'i').toLowerCase().replace(/̇/g, '').replace(/ı/g, 'i');
}

/** The key `recordInboundTurn` stores a Telegram text under and the counselor turn is keyed by: one per update, so a retry never forks a turn. */
export const inboundKeyOf = (updateId: number): string => `tg:in:${updateId}`;

/** `botUsername` (no `@`) comes from config: a renamed bot keeps `/stop@newname` working. */
export function parseTextCommand(text: string, botUsername: string): TextCommand {
  const botSuffix = botSuffixOf(botUsername);
  const trimmed = text.trim();
  const [head = '', ...rest] = trimmed.split(/\s+/);
  const command = head.replace(botSuffix, '');
  if (command === '/start') {
    const token = rest[0];
    return { kind: 'START', token: token !== undefined && LINK_TOKEN.test(token) ? token : undefined };
  }
  // the whole message is the word: "please stop sending" is a sentence for the counselor, not an opt-out
  const word = stopCandidate(trimmed, botSuffix);
  if (word !== undefined && STOP_WORDS.has(word)) return { kind: 'STOP' };
  return { kind: 'PLAIN' };
}
