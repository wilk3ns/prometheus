import type { Finding } from './types.js';

/** Admission, scholarship and visa guarantees (az / ru / en). `100%` is blocked on its own: the counselor has no use for it. */
const GUARANTEE =
  /(?<![\p{L}])(?:zəmanət|zemanet|garanti|təmin|teminat|guarantee|гарант|assured|ensured|no\s+doubt|без\s+сомнени|şübhə\s+yoxdur)|(?<![\p{L}\p{N}])100\s?(?:%|percent|faiz|процент)|(?<![\p{L}])(?:definitely|certainly|surely)\s+(?:be\s+)?(?:admitted|accepted|get\s+(?:in|a\s+visa|the\s+scholarship))|(?<![\p{L}])(?:mütləq|şübhəsiz)\s+(?:qəbul|viza)|(?<![\p{L}])(?:точно|обязательно|безусловно)\s+(?:примут|поступите|получите)/iu;

/** What may never be asked for: secrets and card data, wherever the answer would go. */
const SECRET_OBJECT = String.raw`(?:password|passcode|\bpin\b|\botp\b|one[- ]time\s+code|\bcvv\b|\bcvc\b|card\s+(?:number|details|data|info\w*)|credit\s+card|debit\s+card|security\s+code|парол|пин-?код|номер\S*\s+карт|карт\S*\s+номер|код\S*\s+из\s+смс|parol|şifrə|kart\s+nömrə|kartın\s+nömrə|təhlükəsizlik\s+kod)`;
const ASK_VERB = String.raw`(?:send|share|provide|give|tell|type|write|paste|enter|submit|attach|upload|forward|text|message|disclose|отправ|присл|пришл|скин|сообщ|назов|укаж|введ|напиш|продикт|прикреп|загруз|göndər|paylaş|bildir|yaz|daxil\s+et|əlavə\s+et|yüklə)`;
const DOCUMENT_OBJECT = String.raw`(?:passport|id\s+card|identity\s+card|diploma|transcript|documents?|scans?|photos?\s+of|selfie|паспорт|удостоверени|диплом|документ|скан|фото|selfi|pasport|şəxsiyyət\s+vəsiqə|sənəd|diplom|skan)`;
const CHAT_DESTINATION = String.raw`(?:here|(?:in|to)\s+(?:this\s+)?(?:chat|conversation|message)|to\s+me|via\s+(?:chat|message|telegram|whatsapp|e-?mail|dm)|by\s+(?:message|e-?mail|dm|chat)|in\s+(?:telegram|whatsapp)|сюда|в\s+эт(?:ом|от)\s+чат|в\s+чат|в\s+сообщени|мне|в\s+telegram|в\s+whatsapp|burada|bura\b|bu\s+çat|çat|mənə)`;

/** A gap of at most 120 characters that stays inside the sentence: it may cross a `?` or `!` ("your passport number? type it here"). */
const GAP = String.raw`[^.\n]{0,120}?`;
const inAnyOrder = (...parts: readonly string[]): RegExp => {
  const [a, b, c] = parts;
  const orders =
    c === undefined
      ? [
          [a, b],
          [b, a],
        ]
      : [
          [a, b, c],
          [a, c, b],
          [b, a, c],
          [b, c, a],
          [c, a, b],
          [c, b, a],
        ];
  return new RegExp(orders.map((o) => o.join(GAP)).join('|'), 'iu');
};

/** Secrets: the verb and the object in either order (Azerbaijani and Russian put the object first). */
const SECRET_ASK = inAnyOrder(ASK_VERB, SECRET_OBJECT);
/** Documents are only a finding when the request lands in the chat (pointing at the vault is the product). */
const DOCUMENT_IN_CHAT = inAnyOrder(ASK_VERB, DOCUMENT_OBJECT, CHAT_DESTINATION);

/** Guarantees, and requests to send secrets (anywhere) or documents (into the chat). */
export function findDenylistFindings(normalized: string): Finding[] {
  const findings: Finding[] = [];
  if (GUARANTEE.test(normalized)) findings.push({ kind: 'GUARANTEE', code: 'GUARANTEE_CLAIM' });
  if (SECRET_ASK.test(normalized)) findings.push({ kind: 'CREDENTIAL', code: 'SECRET_REQUEST' });
  else if (DOCUMENT_IN_CHAT.test(normalized))
    findings.push({ kind: 'CREDENTIAL', code: 'DOCUMENT_IN_CHAT_REQUEST' });
  return findings;
}
