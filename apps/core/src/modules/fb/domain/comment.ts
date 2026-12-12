import {
  normalizeRoutePath,
  redactSensitiveText,
  truncateCodePoints,
  MAX_ROUTE_CHARS,
} from '@prometheus/kernel';

const PAY_LINK_PLACEHOLDER = '/p/[REDACTED]';

/** The longest comment the database keeps (`comment_redacted varchar(350)`). */
export const MAX_COMMENT_CHARS = 350;

/**
 * The synchronous pre-database scrubber of a feedback comment (ENG-T6 5.2): Luhn card numbers, CVV statements, JWTs, `/p/*` pay links,
 * passwords, MRZ lines, IBANs, FINs, passport numbers, e-mail addresses and phone numbers are replaced by digit-free tokens, THEN the text is cut
 * to 350 characters. Redaction runs on the whole input first, so a cut can never expose half of an identifier. Blank in, `null` out.
 */
export function scrubFeedbackComment(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const redacted = redactSensitiveText(raw).text.replace(/\s+/g, ' ').trim();
  if (redacted === '') return null;
  return truncateCodePoints(redacted, MAX_COMMENT_CHARS);
}

/**
 * The page a feedback answer was given on. The route is client text too: it is normalised (query, fragment, `/p/<capability>` and identifier
 * segments) and then read by the SAME detector as the comment, so an e-mail, a card number or a bearer token a client puts into a path is
 * redacted before the database sees it.
 */
export function scrubFeedbackRoute(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const normalized = normalizeRoutePath(raw);
  if (normalized === null) return null;
  // the normaliser's own placeholder for a pay-link capability is the redaction, not a link to redact again
  const head = normalized.endsWith(PAY_LINK_PLACEHOLDER)
    ? normalized.slice(0, -PAY_LINK_PLACEHOLDER.length)
    : normalized;
  const tail = head === normalized ? '' : PAY_LINK_PLACEHOLDER;
  const redacted = `${redactSensitiveText(head).text.replace(/\s+/g, ' ').trim()}${tail}`;
  return redacted === '' ? null : truncateCodePoints(redacted, MAX_ROUTE_CHARS);
}
