/**
 * ESLint bans for the T7 web surfaces (apps/web-*, the four frontend packages). esquery has no escaped slash.
 */

/** The workspace packages a web surface may import (ADR-S-T7-01); dependency-cruiser enforces the same list on resolved edges. */
export const WEB_ALLOWED_PACKAGES = [
  'contracts',
  'copy',
  'ui-tokens',
  'api-client',
  'telemetry-core',
  'feedback-whisper',
];

/** Every T7 frontend TypeScript source (typed linting). */
export const WEB_TS_FILES = [
  'apps/web-{public,app,ops}/**/*.{ts,tsx}',
  'packages/{ui-tokens,telemetry-core,feedback-whisper,api-client}/**/*.{ts,tsx}',
];

/** Every T7 frontend file the markup bans apply to (`*.astro/*` are the script blocks eslint-plugin-astro extracts). */
export const WEB_FILES = [
  ...WEB_TS_FILES,
  'apps/web-public/**/*.astro',
  'apps/web-public/**/*.astro/*.{js,ts}',
];

/**
 * Zero client storage (ENG-T7 1.1, ADR-12.1): telemetry-core, feedback-whisper (it renders the Parent Pulse on pay.) and all of
 * web-public (pay. and every pre-consent public page) never touch Web Storage, IndexedDB, the Cache API, CookieStore or
 * document.cookie, read or write. A post-consent public module that needs storage gets its own narrowly scoped override, in review.
 */
export const ZERO_STORAGE_FILES = [
  'packages/{telemetry-core,feedback-whisper}/**/*.{ts,tsx,js,mjs}',
  'apps/web-public/**/*.{ts,tsx,js,mjs,astro}',
  'apps/web-public/**/*.astro/*.{js,ts}',
];

const STORAGE = 'localStorage|sessionStorage|indexedDB|cookieStore|caches|openDatabase';
const STORAGE_MESSAGE =
  'Zero client storage here (ENG-T7 1.1, ADR-12.1): no Web Storage, IndexedDB, Cache API, CookieStore or document.cookie.';

export const NO_CLIENT_STORAGE_GLOBALS = STORAGE.split('|').map((name) => ({
  name,
  message: STORAGE_MESSAGE,
}));

export const NO_CLIENT_STORAGE = [
  { selector: `MemberExpression[property.name=/^(${STORAGE}|cookie)$/]`, message: STORAGE_MESSAGE },
  {
    selector: `MemberExpression[computed=true][property.value=/^(${STORAGE}|cookie)$/]`,
    message: STORAGE_MESSAGE,
  },
  { selector: `Property[key.name=/^(${STORAGE}|cookie)$/]`, message: STORAGE_MESSAGE },
];

const MARKUP_MESSAGE = 'Markup injection is banned on every web surface (ENG-T7 1.1): render text.';

/**
 * No markup or style injection on any web surface: student, counselor, Wiki and feedback strings are always text (ENG-T7 1.1:
 * zero dangerouslySetInnerHTML); styles come from CSS Modules only, never a style attribute (ADR-S-T7-05).
 */
export const NO_UNSAFE_MARKUP = [
  { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: MARKUP_MESSAGE },
  {
    selector: 'AssignmentExpression > MemberExpression.left[property.name=/^(innerHTML|outerHTML)$/]',
    message: MARKUP_MESSAGE,
  },
  {
    selector: 'CallExpression[callee.property.name=/^(insertAdjacentHTML|write|writeln)$/]',
    message: MARKUP_MESSAGE,
  },
  {
    selector: "JSXAttribute[name.name='style']",
    message: 'No style attributes (ADR-S-T7-05): style through a CSS Module class.',
  },
];

/** ADR-S-T7-01 in the editor (dependency-cruiser re-checks resolved edges, but it cannot parse .astro frontmatter). */
export const WEB_RESTRICTED_IMPORTS = {
  patterns: [
    {
      group: [
        '@prometheus/*',
        ...WEB_ALLOWED_PACKAGES.flatMap((name) => [`!@prometheus/${name}`, `!@prometheus/${name}/*`]),
      ],
      message: `A web surface imports only @prometheus/{${WEB_ALLOWED_PACKAGES.join(',')}} (ADR-S-T7-01).`,
    },
    {
      group: ['react', 'react/*', 'react-dom', 'react-dom/*'],
      message:
        'Import from preact, preact/hooks or @preact/signals: `react` is an alias of preact/compat that exists only for TanStack Router (P-1).',
    },
  ],
};

/** pay. and telemetry-core keep @prometheus/contracts (zod) out of their bundles: types only (ADR-S-T7-01, 110 KB / 2.8 KB budgets). */
export const CONTRACTS_TYPES_ONLY = {
  paths: [
    {
      name: '@prometheus/contracts',
      allowTypeImports: true,
      message:
        'Types only here (ADR-S-T7-01): `import type` from @prometheus/contracts keeps zod out of the bundle.',
    },
  ],
};

/** Files that may import @prometheus/contracts as types only. */
export const CONTRACTS_TYPES_ONLY_FILES = [
  'packages/telemetry-core/**/*.{ts,tsx}',
  'apps/web-public/src/pay/**/*.{ts,tsx}',
];
