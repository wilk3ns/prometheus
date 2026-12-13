/** The three product locales (ENG-T7 1.1). `ops.` renders `en` only (ADR-S-T7-17). */
export const UI_LOCALES = ['az', 'ru', 'en'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];

export const isUiLocale = (value: string): value is UiLocale =>
  (UI_LOCALES as readonly string[]).includes(value);

/** Each locale's own name, written in that locale (a language is always offered in its own words). */
export const LOCALE_NATIVE_NAMES: Readonly<Record<UiLocale, string>> = {
  az: 'Azərbaycanca',
  ru: 'Русский',
  en: 'English',
};

/**
 * Studio-authored control microcopy of the shared primitives (ADR-S-T7-17: not regulated text; regulated strings come only from
 * `@prometheus/copy`). az/ru await native review before T8 (ARCHITECT-T7-PLAN UPSTREAM_FLAGS 5).
 */
export const UI_LABELS: Readonly<
  Record<
    UiLocale,
    { close: string; dismiss: string; language: string; loading: string; notifications: string }
  >
> = {
  az: {
    close: 'Bağla',
    dismiss: 'Gizlət',
    language: 'Dil',
    loading: 'Yüklənir',
    notifications: 'Bildirişlər',
  },
  ru: {
    close: 'Закрыть',
    dismiss: 'Скрыть',
    language: 'Язык',
    loading: 'Загрузка',
    notifications: 'Уведомления',
  },
  en: {
    close: 'Close',
    dismiss: 'Dismiss',
    language: 'Language',
    loading: 'Loading',
    notifications: 'Notifications',
  },
};
