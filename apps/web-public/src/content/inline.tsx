import type { ComponentChildren } from 'preact';

/**
 * Renders the inline Markdown of a verbatim source line (`**strong**`, `*em*`, `` `code` ``) as elements, never as HTML: every piece of
 * text goes through Preact's text escaping. A backticked `https://` URL becomes an external link (`rel="noopener noreferrer"`); any
 * other backticked span is set in JetBrains Mono (`data-mono`: prices, ranges, IDs). Nesting (a code span inside bold) is supported.
 */
const TOKEN = /\*\*(.+?)\*\*|\*([^*\s][^*]*?)\*|`([^`]+)`/;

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
    const [whole, strong, em, code] = match;
    const key = out.length;
    if (strong !== undefined) out.push(<strong key={key}>{inline(strong)}</strong>);
    else if (em !== undefined) out.push(<em key={key}>{inline(em)}</em>);
    else if (code !== undefined) {
      const href = safeHttpsHref(code);
      out.push(
        href === null ? (
          <span key={key} data-mono="">
            {code}
          </span>
        ) : (
          <a key={key} href={href} rel="noopener noreferrer" data-mono="">
            {code}
          </a>
        ),
      );
    }
    rest = rest.slice(match.index + whole.length);
  }
  return out;
}

/** A line the source sets in bold as a whole (an FAQ question, a table row label): the text without its one wrapping pair. */
export const unwrapStrong = (text: string): string => /^\*\*((?:(?!\*\*).)+)\*\*$/.exec(text)?.[1] ?? text;

/** The plain text a reader sees (markers removed): for `<title>`, `aria-label` and tests. */
export const plainText = (text: string): string =>
  text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*([^*\s][^*]*?)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');

/** `inline()` as a component, for `.astro` templates (Astro renders Preact components, not bare Preact vnodes). */
export function Inline({ text }: { readonly text: string }) {
  return <>{inline(text)}</>;
}
