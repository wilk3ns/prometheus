export const LOCALES = ['az', 'ru', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

const isLocale = (value: string): value is Locale => (LOCALES as readonly string[]).includes(value);

/** The locale the document is rendered in (`html[lang]`, which also drives the script-switching font rule); `en` when unset. */
export function documentLocale(): Locale {
  const lang = document.documentElement.lang.toLowerCase().split('-')[0] ?? '';
  return isLocale(lang) ? lang : 'en';
}
