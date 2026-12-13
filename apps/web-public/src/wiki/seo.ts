import { UI_LOCALES, type UiLocale } from '@prometheus/ui-tokens/locale';
import { DEFAULT_LOCALE } from '../routing';
import type { ProgramDetail, UniversityDetail, UniversitySummary } from './decode';

/**
 * Search metadata of the SEO wiki (T7 M-A2; ENG-T7 M-A "Programmatic SEO Wiki"): schema.org JSON-LD and the per-locale wiki sitemaps.
 * Every value is API data or a URL of this site; a field the API does not send is left out, never filled.
 */

/** The wiki's locale-independent paths (the chrome's `PageRef.path`). */
export const WIKI_PATHS = {
  hub: '/wiki/',
  destination: (iso2: string) => `/wiki/destinations/${iso2.toLowerCase()}/`,
  university: (slug: string) => `/wiki/universities/${slug}/`,
  program: (slug: string) => `/wiki/programs/${slug}/`,
} as const;

/**
 * JSON for a `<script type="application/ld+json">` data block. `JSON.stringify` alone is not safe inside HTML: a string value holding
 * `</script>` or `<!--` would end or alter the element. Every `<`, `>` and `&` becomes its `\u` escape (the same JSON value), as do
 * U+2028 / U+2029. The output cannot contain a tag, a comment or an entity.
 */
declare const JSON_LD_TEXT: unique symbol;
/** Text that came out of `jsonLdText` (the only producer): the head's JSON-LD slot accepts nothing else. */
export type JsonLdText = string & { readonly [JSON_LD_TEXT]: true };

export const jsonLdText = (value: unknown): JsonLdText =>
  JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  ) as JsonLdText;

type Node = Record<string, unknown>;

/** Drops `undefined` members, so an absent API field is absent from the JSON-LD too. */
const compact = (node: Node): Node =>
  Object.fromEntries(Object.entries(node).filter(([, v]) => v !== undefined));

export interface Crumb {
  readonly name: string;
  readonly href: string;
}

const breadcrumbs = (crumbs: readonly Crumb[], site: URL): Node => ({
  '@type': 'BreadcrumbList',
  itemListElement: crumbs.map((c, i) => ({
    '@type': 'ListItem',
    position: i + 1,
    name: c.name,
    item: new URL(c.href, site).href,
  })),
});

const graph = (...nodes: Node[]): Node => ({ '@context': 'https://schema.org', '@graph': nodes });

export function universityListLd(
  name: string,
  url: string,
  universities: readonly UniversitySummary[],
  crumbs: readonly Crumb[],
  locale: UiLocale,
  site: URL,
): JsonLdText {
  return jsonLdText(
    graph(
      {
        '@type': 'CollectionPage',
        name,
        url,
        inLanguage: locale,
        mainEntity: {
          '@type': 'ItemList',
          numberOfItems: universities.length,
          itemListElement: universities.map((u, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: u.nameEn,
            url: new URL(`/${locale}${WIKI_PATHS.university(u.slug)}`, site).href,
          })),
        },
      },
      breadcrumbs(crumbs, site),
    ),
  );
}

const officialSite = (domain: string | undefined): string | undefined =>
  domain !== undefined && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? `https://${domain}/` : undefined;

const universityNode = (
  u: Pick<UniversitySummary, 'nameEn' | 'nameLocal' | 'countryIso2' | 'cityName' | 'officialDomain'>,
  url: string | undefined,
): Node =>
  compact({
    '@type': 'CollegeOrUniversity',
    name: u.nameEn,
    alternateName: u.nameLocal,
    url,
    sameAs: officialSite(u.officialDomain),
    address: compact({
      '@type': 'PostalAddress',
      addressLocality: u.cityName,
      addressCountry: u.countryIso2,
    }),
  });

export function universityLd(
  u: UniversityDetail,
  url: string,
  crumbs: readonly Crumb[],
  site: URL,
): JsonLdText {
  return jsonLdText(graph(universityNode(u, url), breadcrumbs(crumbs, site)));
}

export function programLd(
  p: ProgramDetail,
  url: string,
  universityUrl: string,
  crumbs: readonly Crumb[],
  site: URL,
): JsonLdText {
  const season = p.seasons[0];
  return jsonLdText(
    graph(
      compact({
        '@type': 'EducationalOccupationalProgram',
        name: p.nameEn,
        alternateName: p.nameLocal,
        url,
        sameAs: p.officialProgramUrl,
        educationalProgramMode: 'full-time',
        // the credential level by its code: schema.org takes free text and the code is what the API states
        educationalCredentialAwarded: p.degreeLevel,
        inLanguage: p.instructionLanguage,
        numberOfCredits: p.ectsTotal,
        provider: universityNode(
          {
            nameEn: p.university.nameEn,
            nameLocal: undefined,
            countryIso2: p.university.countryIso2,
            cityName: p.university.cityName,
            officialDomain: undefined,
          },
          universityUrl,
        ),
        applicationStartDate: season?.windowOpenAt,
        applicationDeadline: season?.windowCloseAt,
        startDate: season?.classesStart,
        offers:
          season?.tuitionAnnualEur === undefined
            ? undefined
            : {
                '@type': 'Offer',
                category: 'Tuition',
                price: season.tuitionAnnualEur,
                priceCurrency: 'EUR',
                priceSpecification: {
                  '@type': 'UnitPriceSpecification',
                  price: season.tuitionAnnualEur,
                  priceCurrency: 'EUR',
                  unitText: 'YEAR',
                },
              },
      }),
      breadcrumbs(crumbs, site),
    ),
  );
}

const xml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/**
 * A sitemap `urlset`: each entry is one locale's URL of a page and names the page's az/ru/en + x-default alternates (Google's sitemap
 * hreflang form). A sitemap may only list URLs under its own directory: the wiki has one per locale (`/{locale}/wiki/sitemap.xml`, SSR),
 * the prerendered pages one at the root (`/sitemap-pages.xml`).
 */
export function urlset(
  entries: readonly { readonly locale: UiLocale; readonly path: string }[],
  site: URL,
): string {
  const href = (l: UiLocale, path: string) => xml(new URL(`/${l}${path}`, site).href);
  const urls = entries.map(({ locale, path }) =>
    [
      '  <url>',
      `    <loc>${href(locale, path)}</loc>`,
      ...UI_LOCALES.map((l) => `    <xhtml:link rel="alternate" hreflang="${l}" href="${href(l, path)}"/>`),
      `    <xhtml:link rel="alternate" hreflang="x-default" href="${href(DEFAULT_LOCALE, path)}"/>`,
      '  </url>',
    ].join('\n'),
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}

export function sitemapIndex(locations: readonly string[]): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...locations.map((loc) => `  <sitemap><loc>${xml(loc)}</loc></sitemap>`),
    '</sitemapindex>',
    '',
  ].join('\n');
}

export const isLocale = (value: string | undefined): value is UiLocale =>
  (UI_LOCALES as readonly string[]).includes(value ?? '');
