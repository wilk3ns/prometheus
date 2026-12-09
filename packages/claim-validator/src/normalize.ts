/** Format (Cf) and control characters: invisible, so a model or a pasted source can put them anywhere (`ht\u200Btps://`, a BiDi override). */
const INVISIBLE = /[\p{Cf}\p{Cc}]/gu;

/**
 * The one text every detector reads: NFKC (full-width forms, compatibility digits and letters), invisible characters removed (a newline
 * and a tab become a space first, so removing a control never glues two words), and the ideographic full stops mapped to `.`.
 */
export function normalizeReply(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\t\n\r\u2028\u2029]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(/[\u3002\uff0e\uff61]/g, '.');
}
