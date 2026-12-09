import { redactSensitiveText, truncateCodePoints } from '@prometheus/kernel';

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
