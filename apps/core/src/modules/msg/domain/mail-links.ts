import type { Locale } from '@prometheus/contracts';

/**
 * The links a mailbox carries back to the public site (ENG-T7 M-0.2b). The token rides the URL FRAGMENT, never the path or the query: the page reads it
 * with script, removes it from the address bar, and acts only on a tap, so a link scanner that merely fetches the URL spends nothing and no log line
 * holds a bearer. `publicOrigin` is the apex (the marketing site), not the student app: `/{locale}/unsubscribe/` and `/{locale}/reminders/mute/` are its pages.
 */
export const unsubscribePageUrl = (publicOrigin: string, locale: Locale, token: string): string =>
  `${publicOrigin}/${locale}/unsubscribe/#u=${token}`;

export const mutePageUrl = (publicOrigin: string, locale: Locale, token: string): string =>
  `${publicOrigin}/${locale}/reminders/mute/#m=${token}`;

/** The RFC 8058 one-click endpoint of the `List-Unsubscribe` header: an API call, served on the same public origin (the apex forwards `/api/v1/public/*`). */
export const unsubscribeApiUrl = (publicOrigin: string, token: string): string =>
  `${publicOrigin}/api/v1/public/unsubscribe/${token}`;

const escapeAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface MailLink {
  readonly href: string;
  /** Visible text, ALREADY safe HTML (a COPY-U1 string rendered with `escape: 'html'`) or the escaped URL itself. */
  readonly labelHtml: string;
}

/** The visible text of a link that has no COPY-U1 label: the URL itself, escaped. */
export const urlLabel = (href: string): string => escapeAttr(href);

/** Appends the links, one per line, after the rendered body. No link, no change. */
export function withMailLinks(html: string, links: readonly MailLink[]): string {
  if (links.length === 0) return html;
  return `${html}${links.map((l) => `<br><br><a href="${escapeAttr(l.href)}">${l.labelHtml}</a>`).join('')}`;
}
