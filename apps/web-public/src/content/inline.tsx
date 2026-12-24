import { UI_LOCALES } from '@prometheus/ui-tokens/locale';
import type { ComponentChildren } from 'preact';
import { PAGES, localePath } from '../routing';

/**
 * Renders the inline Markdown of a verbatim source line (`**strong**`, `*em*`, `` `code` ``, `[text](/page)`) as elements, never as HTML:
 * every piece of text goes through Preact's text escaping. A backticked `https://` URL becomes an external link
 * (`rel="noopener noreferrer"`), a backticked e-mail address a `mailto:` link; any other backticked span is set in JetBrains Mono
 * (`data-mono`: prices, ranges, IDs). A Markdown link may only name a page of this site. Nesting (a link or a code span inside bold) is
 * supported.
 */
const TOKEN = /\*\*(.+?)\*\*|\*([^*\s][^*]*?)\*|`([^`]+)`|\[([^\]]+)\]\((\/[^)\s]*)\)/;
const EMAIL = /^[a-z0-9.-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * The served path of a link in the legal texts. They write `/refund-policy` on the English page and `/az/refund-policy` on the
 * Azerbaijani one; every page of the site lives under `/{locale}/`, so the unprefixed form is the English page. Unknown target: throws,
 * which fails the build (a dead link in a legal text never ships).
 */
export function sitePageHref(target: string): string {
  const [, prefix, path] = /^(?:\/(az|ru|en)(?=\/))?(\/.*?)\/?$/.exec(target) ?? [];
  const locale = UI_LOCALES.find((l) => l === prefix) ?? 'en';
  const page = (Object.keys(PAGES) as (keyof typeof PAGES)[]).find((id) => PAGES[id] === `${path ?? ''}/`);
  if (page === undefined) throw new Error(`legal text links to an unknown page: ${target}`);
  return localePath(locale, page);
}

export function safeHttpsHref(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.href : null;
  } catch {
    return null;
  }
}

export function inline(text: string): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let rest = text;
  while (rest !== '') {
    const match = TOKEN.exec(rest);
    if (match === null) {
      out.push(rest);
      break;
    }
    if (match.index > 0) out.push(rest.slice(0, match.index));
    const [whole, strong, em, code, label, target] = match;
    const key = out.length;
    if (strong !== undefined) out.push(<strong key={key}>{inline(strong)}</strong>);
    else if (em !== undefined) out.push(<em key={key}>{inline(em)}</em>);
    else if (code !== undefined) {
      const href = safeHttpsHref(code);
      out.push(
        EMAIL.test(code) ? (
          <a key={key} href={`mailto:${code}`} data-mono="">
            {code}
          </a>
        ) : href === null ? (
          <span key={key} data-mono="">
            {code}
          </span>
        ) : (
          <a key={key} href={href} rel="noopener noreferrer" data-mono="">
            {code}
          </a>
        ),
      );
    } else if (label !== undefined && target !== undefined)
      out.push(
        <a key={key} href={sitePageHref(target)}>
          {inline(label)}
        </a>,
      );
    rest = rest.slice(match.index + whole.length);
  }
  return out;
}

/** `inline()` as a component, for `.astro` templates (Astro renders Preact components, not bare Preact vnodes). */
export function Inline({ text }: { readonly text: string }) {
  return <>{inline(text)}</>;
}
