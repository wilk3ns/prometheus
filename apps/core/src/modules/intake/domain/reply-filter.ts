/**
 * Chat reply output filter (T3 review MEDIUM-7, minimal until the T6 claim validators): an RTE-intake.chat reply is
 * untrusted model output. It is withheld when it carries
 *  - a URL or bare domain that is not on `wiki.official_domain_allowlist`,
 *  - a money amount (currency symbol / code next to a number), or
 *  - a deadline-like date (numeric dates, ISO dates, or a day + month name),
 * because the intake assistant may never state prices, deadlines or third-party links (prompt rule, enforced here).
 */
export interface AllowedHost {
  readonly host: string;
  readonly allowSubdomains: boolean;
}

export type ReplyVerdict =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'URL' | 'MONEY' | 'DATE' };

const URL_LIKE =
  /\bhttps?:\/\/[^\s<>"')]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|edu|gov|eu|az|ru|it|de|pl|hu|tr|uk|io|app|info)\b/giu;
const MONEY =
  /(?:[€$£₼₺]|\b(?:eur|euro|euros|usd|azn|manat|try|lira|pln|zł|zloty|huf|forint|евро|долл|манат|руб))\s?\d|\d[\d\s.,]*\s?(?:[€$£₼₺]|\b(?:eur|euro|euros|usd|azn|manat|try|lira|pln|zł|zloty|huf|forint|евро|долл|манат|руб))/iu;
const MONTHS =
  '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|yanvar|fevral|mart|aprel|may|iyun|iyul|avqust|sentyabr|oktyabr|noyabr|dekabr|январ|феврал|март|апрел|мая|май|июн|июл|август|сентябр|октябр|ноябр|декабр)';
const DATES = new RegExp(
  `\\b\\d{4}-\\d{2}-\\d{2}\\b|\\b\\d{1,2}[./]\\d{1,2}[./]\\d{2,4}\\b|\\b\\d{1,2}\\s*${MONTHS}|${MONTHS}[a-zа-я]*\\s+\\d{1,2}\\b`,
  'iu',
);

function hostOf(candidate: string): string {
  const raw = candidate.replace(/^https?:\/\//i, '');
  return (raw.split(/[/?#:]/)[0] ?? '')
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');
}

function hostAllowed(host: string, allowed: readonly AllowedHost[]): boolean {
  return allowed.some(
    (a) => host === a.host || host === `www.${a.host}` || (a.allowSubdomains && host.endsWith(`.${a.host}`)),
  );
}

export function screenReply(reply: string, allowed: readonly AllowedHost[]): ReplyVerdict {
  for (const m of reply.matchAll(URL_LIKE)) {
    if (!hostAllowed(hostOf(m[0]), allowed)) return { ok: false, reason: 'URL' };
  }
  if (MONEY.test(reply)) return { ok: false, reason: 'MONEY' };
  if (DATES.test(reply)) return { ok: false, reason: 'DATE' };
  return { ok: true };
}
