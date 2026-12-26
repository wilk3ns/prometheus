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
  'runtime-config',
];

/** Every T7 frontend TypeScript source (typed linting). */
export const WEB_TS_FILES = [
  'apps/web-{public,app,ops}/**/*.{ts,tsx}',
  'packages/{ui-tokens,telemetry-core,feedback-whisper,api-client,runtime-config}/**/*.{ts,tsx}',
];

/** Every T7 frontend file the markup bans apply to (`*.astro/*` are the script blocks eslint-plugin-astro extracts). */
export const WEB_FILES = [
  ...WEB_TS_FILES,
  'apps/web-public/**/*.astro',
  'apps/web-public/**/*.astro/*.{js,ts}',
];

/**
 * Zero client storage (ENG-T7 1.1 items 2 and 4, ADR-12.1, ADR-S-T7-07, G2/G5): every shipped source of every web surface and shared
 * frontend package never touches Web Storage, IndexedDB, the Cache API, CookieStore, OPFS (`navigator.storage`), service workers or
 * document.cookie, read or write. That covers pay./apex (zero pre-consent storage, the no-banner position of COMM U-1) and app./ops.
 * (the access token lives in memory only; the session is the server's HttpOnly cookie). Shipped sources only (`src/`, plus the whole
 * web-public app): tests and the test-only gallery probe storage on purpose. A post-consent module that genuinely needs storage gets its
 * own narrowly scoped override, in review.
 */
export const ZERO_STORAGE_FILES = [
  'packages/{ui-tokens,telemetry-core,feedback-whisper,api-client,runtime-config}/src/**/*.{ts,tsx,js,mjs}',
  'apps/web-{app,ops}/src/**/*.{ts,tsx,js,mjs}',
  'apps/web-public/**/*.{ts,tsx,js,mjs,astro}',
  'apps/web-public/**/*.astro/*.{js,ts}',
];

const STORAGE = 'localStorage|sessionStorage|indexedDB|cookieStore|caches|openDatabase|serviceWorker';
/** Names distinctive enough to ban anywhere inside a string (a `Reflect.get(globalThis, 'localStorage')`, a template key). */
const STORAGE_DISTINCT = 'localStorage|sessionStorage|indexedDB|cookieStore|openDatabase|serviceWorker';
/** The browser globals a storage API hangs off. */
const BROWSER_GLOBAL = '^(window|globalThis|self|document|navigator)$';
const STORAGE_MESSAGE =
  'Zero client storage on every web surface (ENG-T7 1.1, ADR-12.1, ADR-S-T7-07): no Web Storage, IndexedDB, Cache API, CookieStore, ' +
  'navigator.storage, service worker or document.cookie.';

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
  // navigator.storage (OPFS getDirectory, persist, estimate), however the navigator is reached
  {
    selector: "MemberExpression[object.name='navigator'][property.name='storage']",
    message: STORAGE_MESSAGE,
  },
  {
    selector: "MemberExpression[object.property.name='navigator'][property.name='storage']",
    message: STORAGE_MESSAGE,
  },
  // destructuring: `const { localStorage } = window`, `const { storage } = navigator`
  { selector: `Property[key.name=/^(${STORAGE}|cookie)$/]`, message: STORAGE_MESSAGE },
  { selector: `Property[key.value=/^(${STORAGE}|cookie)$/]`, message: STORAGE_MESSAGE },
  {
    selector: "VariableDeclarator[init.name='navigator'] Property[key.name='storage']",
    message: STORAGE_MESSAGE,
  },
  // any computed or reflective access to a browser global (`window[\`localStorage\`]`, `document['coo' + 'kie']`, `Reflect.get(self, k)`)
  { selector: `MemberExpression[computed=true][object.name=/${BROWSER_GLOBAL}/]`, message: STORAGE_MESSAGE },
  {
    selector: `CallExpression[callee.object.name='Reflect'][arguments.0.name=/${BROWSER_GLOBAL}/]`,
    message: STORAGE_MESSAGE,
  },
  // the storage names as data: a string or template literal that names one is how every indirect access starts
  { selector: `Literal[value=/(${STORAGE_DISTINCT})/]`, message: STORAGE_MESSAGE },
  { selector: `Literal[value=/^(caches|cookie|storage)$/]`, message: STORAGE_MESSAGE },
  { selector: `TemplateElement[value.raw=/(${STORAGE_DISTINCT})/]`, message: STORAGE_MESSAGE },
  { selector: `TemplateElement[value.raw=/^(caches|cookie|storage)$/]`, message: STORAGE_MESSAGE },
];

const MARKUP_MESSAGE = 'Markup injection is banned on every web surface (ENG-T7 1.1): render text.';
const API_PATH_START = '/^[/]api[/]v1[/]/';
const API_PATH_MESSAGE =
  'Build a parameterised API path with apiPath`/api/v1/x/${id}` from @prometheus/api-client: it encodes every value and refuses ' +
  'dot segments (ADR-S-T7-10, client-side path traversal).';

/**
 * No markup, style or path injection on any web surface: student, counselor, Wiki and feedback strings are always text (ENG-T7 1.1:
 * zero dangerouslySetInnerHTML); styles come from CSS Modules only, never a style attribute (ADR-S-T7-05); a runtime value reaches an
 * API path only through `apiPath` (ADR-S-T7-10).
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
  // path injection is the same family: a runtime value enters an API path only through api-client's `apiPath` tag (R2 HIGH-2). Only that
  // tag is exempt (MED-B: `String.raw` is not); the binding check is the type (`request()` takes only an `ApiPath`)
  {
    selector: `TemplateLiteral[expressions.length>0][quasis.0.value.raw=${API_PATH_START}]:not(TaggedTemplateExpression[tag.name='apiPath'] > .quasi)`,
    message: API_PATH_MESSAGE,
  },
  { selector: `BinaryExpression[operator='+'][left.value=${API_PATH_START}]`, message: API_PATH_MESSAGE },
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
