import type { UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * Display formatting of server figures (never arithmetic on money: a cent amount is only divided for display). Fees follow the mockup's
 * `fmtEur` (`€` + toFixed(2), the same in every language: one notation across the portal, the pay. page and the receipts); whole euro
 * amounts (tuition) are grouped en-US style like the mockup's sample texts. Dates spell the month out (no 03/04 ambiguity).
 */
export function eur(cents: number): string {
  return `€${(cents / 100).toFixed(2)}`;
}

export function wholeEur(euros: number): string {
  return `€${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(euros)}`;
}

/** The mockup's `getInitials` (dashboard.js): two letters of a name for the logo box when no logo exists. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return (parts[0] ?? '').slice(0, 2).toUpperCase();
  return `${(parts[0] ?? '').charAt(0)}${(parts[parts.length - 1] ?? '').charAt(0)}`.toUpperCase();
}

/** Azerbaijani month names (lower case, as written mid-sentence): Chromium's ICU has no az month data and prints "2027 M07 15". */
const AZ_MONTHS = [
  'yanvar',
  'fevral',
  'mart',
  'aprel',
  'may',
  'iyun',
  'iyul',
  'avqust',
  'sentyabr',
  'oktyabr',
  'noyabr',
  'dekabr',
] as const;

/** An instant as a calendar date in UTC (the server's deadlines are UTC instants; the wiki stores no university time zone). */
export function longDate(locale: UiLocale, iso: string): string {
  const at = new Date(iso);
  if (locale === 'az')
    return `${String(at.getUTCDate())} ${AZ_MONTHS[at.getUTCMonth()] ?? ''} ${String(at.getUTCFullYear())}`;
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(at);
}
