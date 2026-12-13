import { LOCALE_NATIVE_NAMES, UI_LABELS, UI_LOCALES, type UiLocale } from '../locale.js';
import { cx } from './cx.js';
import styles from './language-switch.module.css';

/**
 * The az / ru / en switch. With `hrefFor` it renders links (web-public: `/{locale}/...` routes, `hreflang`, `aria-current`); with `onSelect`
 * it renders toggle buttons (app.: the locale is state). Each option shows its code and carries the language's own name for assistive
 * technology, in that language (`lang`), so the accessible name contains the visible code (WCAG 2.5.3).
 */
export type LanguageSwitchProps = {
  readonly current: UiLocale;
  /** The locale the surrounding UI is in (labels the group); defaults to `current`. */
  readonly uiLocale?: UiLocale;
  readonly tone?: 'light' | 'dark';
  readonly class?: string;
} & (
  | { readonly hrefFor: (locale: UiLocale) => string; readonly onSelect?: never }
  | { readonly onSelect: (locale: UiLocale) => void; readonly hrefFor?: never }
);

export function LanguageSwitch(props: LanguageSwitchProps) {
  const { current, uiLocale = current, tone = 'light', class: extra } = props;
  const label = UI_LABELS[uiLocale].language;
  const items = UI_LOCALES.map((locale) => {
    const active = locale === current;
    const text = (
      <>
        <span aria-hidden="true">{locale.toUpperCase()}</span>
        <span class={styles['full']}>
          {locale.toUpperCase()} {LOCALE_NATIVE_NAMES[locale]}
        </span>
      </>
    );
    return (
      <li key={locale} class={styles['item']}>
        {props.hrefFor !== undefined ? (
          <a
            class={styles['option']}
            href={props.hrefFor(locale)}
            hrefLang={locale}
            lang={locale}
            aria-current={active ? 'true' : undefined}
          >
            {text}
          </a>
        ) : (
          <button
            type="button"
            class={styles['option']}
            lang={locale}
            aria-pressed={active}
            onClick={() => {
              if (!active) props.onSelect(locale);
            }}
          >
            {text}
          </button>
        )}
      </li>
    );
  });
  return (
    <nav aria-label={label} class={cx(tone === 'dark' && styles['dark'], extra)}>
      <ul class={styles['list']} role="list">
        {items}
      </ul>
    </nav>
  );
}
