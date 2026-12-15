// the locale list without the primitives' stylesheets: pay. imports this module, and a CSS side effect would land in its 110 KB shell
import { UI_LOCALES, type UiLocale } from '@prometheus/ui-tokens/locale';

/**
 * Public-site routing (M-A1): every page lives under `/{locale}/`. `az` is the default market (marketing/04 §1.1 "Default for AZ"): the
 * bare root redirects there, and it is the `x-default` alternate. Paths always end in `/` (Astro `build.format: 'directory'`).
 */
export const DEFAULT_LOCALE: UiLocale = 'az';

/** The locale-independent part of every prerendered page, as served under `/{locale}`. */
export const PAGES = {
  home: '/',
  terms: '/terms/',
  privacy: '/privacy/',
  refundPolicy: '/refund-policy/',
  imprint: '/legal/imprint/',
  unsubscribe: '/unsubscribe/',
  mute: '/reminders/mute/',
} as const;
export type PageId = keyof typeof PAGES;

export const localePath = (locale: UiLocale, page: PageId): string => `/${locale}${PAGES[page]}`;

/**
 * A page the shared chrome and head can sit on: a prerendered page by id, or a server-rendered page (the SEO wiki, ADR-S-T7-03) by its
 * locale-independent path (`/wiki/universities/<slug>/`), so its language links and alternates name the same page in every locale.
 */
export type PageRef = PageId | { readonly path: string };

export const pageHref = (locale: UiLocale, page: PageRef): string =>
  typeof page === 'string' ? localePath(locale, page) : `/${locale}${page.path}`;

/** `getStaticPaths` for every `[locale]` page. */
export const localeStaticPaths = () => UI_LOCALES.map((locale) => ({ params: { locale } }));

export interface Alternate {
  readonly hreflang: UiLocale | 'x-default';
  readonly href: string;
}

/** Absolute `hreflang` alternates of one page (Google requires absolute URLs and a self-reference). */
export function alternates(site: URL, page: PageRef): readonly Alternate[] {
  return [
    ...UI_LOCALES.map((locale) => ({ hreflang: locale, href: new URL(pageHref(locale, page), site).href })),
    { hreflang: 'x-default', href: new URL(pageHref(DEFAULT_LOCALE, page), site).href },
  ];
}

/**
 * Entry points into the student app (`app.` origin, M-B1). The app owns these routes; web-public only links to them. `intake=chat` asks
 * the app to open the silent chat instead of the voice call (marketing/04 §1.2 secondary action).
 */
export function appHref(appOrigin: string, locale: UiLocale, entry: 'start' | 'chat' | 'signIn'): string {
  const url = new URL(entry === 'signIn' ? '/sign-in' : '/start', appOrigin);
  url.searchParams.set('lang', locale);
  if (entry === 'chat') url.searchParams.set('intake', 'chat');
  return url.href;
}
