/**
 * Canonical email form used for `email_canonical_hmac` and account linking: NFKC, trimmed, lower-cased. No
 * provider-specific rewriting (dots / plus tags stay significant), so two inboxes never collapse into one account.
 */
export function canonicalEmail(email: string): string {
  return email.normalize('NFKC').trim().toLowerCase();
}

/** First token of a Latin full name (voice-agent `first_name` dynamic variable); empty when unknown. */
export function firstName(fullNameLatin: string | null): string {
  return fullNameLatin?.trim().split(/\s+/)[0] ?? '';
}
