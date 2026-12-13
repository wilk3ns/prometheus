import { signal } from '@preact/signals';
import { isUiLocale, type UiLocale } from '@prometheus/ui-tokens/locale';

export const LOCALES = ['az', 'ru', 'en'] as const;
/** The mockups' own order of their language buttons (landing header, sign-in, portal rail, Settings): EN, AZ, RU. */
export const LANGUAGE_BUTTON_ORDER = ['en', 'az', 'ru'] as const;
export type Locale = UiLocale;

/**
 * The portal's display language (ephemeral UI state, ADR-S-T7-04: a signal, never stored). Order of precedence: the entry link's
 * `?lang=` (the landing passes its locale), then the account's `preferred_language` once signed in, then the browser language, then `en`.
 * Every change writes `html[lang]`, which drives the script-switching font rule (ADR-11.2: Inter for az/ru).
 */
export const locale = signal<Locale>(initialLocale());

function initialLocale(): Locale {
  const fromUrl = new URLSearchParams(location.search).get('lang') ?? '';
  if (isUiLocale(fromUrl)) return fromUrl;
  const browser = (navigator.language || '').toLowerCase().split('-')[0] ?? '';
  return isUiLocale(browser) ? browser : 'en';
}

/** Whether the entry link named the language (then the account's stored language does not override it on sign-in). */
export const localeFromEntry = isUiLocale(new URLSearchParams(location.search).get('lang') ?? '');

export function setLocale(next: Locale): void {
  locale.value = next;
}

locale.subscribe((value) => {
  document.documentElement.lang = value;
});

/** The locale the document is rendered in (`html[lang]`); `en` when unset. */
export function documentLocale(): Locale {
  const lang = document.documentElement.lang.toLowerCase().split('-')[0] ?? '';
  return isUiLocale(lang) ? lang : 'en';
}
