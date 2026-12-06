/**
 * Is an SMTP send failure a PERMANENT RECIPIENT rejection (architect consult-2 Q2)? Deliberately narrow: a misread of
 * our own failure (auth, reputation, policy, outage) as permanent would silently move every receipt to the portal
 * fallback, while a permanent bounce misread as transient only costs an ops page.
 *
 * Permanent only when ALL hold:
 *  1. `code === 'EENVELOPE'`, the failing command is `RCPT TO`, and (when nodemailer lists `rejected`) the recipient
 *     is among the rejected addresses: the rejection happened at the recipient stage, not at AUTH / MAIL FROM / DATA;
 *  2. `responseCode` is 550, 551, 552, 553 or 556 (RFC 7504 null MX);
 *  3. an RFC 3463 enhanced code in the response, when present, is `5.1.x` or `5.2.1` / `5.2.2`.
 * Everything else (4xx, 5.7.x policy, 5.3/5.4/5.5, EAUTH, EMESSAGE, connection / TLS / DNS) is transient.
 * Never read `response` into a message or a log: it often echoes the recipient address.
 */
export interface SmtpErrorShape {
  readonly code?: unknown;
  readonly command?: unknown;
  readonly responseCode?: unknown;
  readonly response?: unknown;
  readonly rejected?: unknown;
}

const PERMANENT_REPLY_CODES: ReadonlySet<number> = new Set([550, 551, 552, 553, 556]);
const ENHANCED = /\b5\.(\d{1,3})\.(\d{1,3})\b/;

export function isPermanentRecipientRejection(err: SmtpErrorShape, recipient: string): boolean {
  if (err.code !== 'EENVELOPE') return false;
  if (typeof err.command !== 'string' || !/^RCPT TO/i.test(err.command)) return false;
  if (Array.isArray(err.rejected) && err.rejected.length > 0) {
    const wanted = recipient.trim().toLowerCase();
    if (!err.rejected.some((r) => typeof r === 'string' && r.trim().toLowerCase() === wanted)) return false;
  }
  if (typeof err.responseCode !== 'number' || !PERMANENT_REPLY_CODES.has(err.responseCode)) return false;
  const enhanced = typeof err.response === 'string' ? ENHANCED.exec(err.response) : null;
  if (enhanced === null) return true;
  const cls = Number(enhanced[1]);
  const detail = Number(enhanced[2]);
  return cls === 1 || (cls === 2 && (detail === 1 || detail === 2));
}
