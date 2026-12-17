// The edge matrix (ADR-S-T7-09, -10, -15): ONE file that says, per origin, which headers it sends, which CSP it enforces, which same-origin API
// paths it forwards and to which upstream, and which static root it serves. `render-caddyfile.mjs` turns it into the Caddyfile; T8's production
// edge renders the same matrix with `profile: 'prod'`. Nothing here is Caddy syntax: the data is the contract, the renderer is replaceable.
//
// Decisions an agent must be able to find in one place:
//   - script-src / style-src are `'self'` plus the sha256 sources pinned in apps/web-public/csp/inline-hashes.json (apex + pay. only); never 'unsafe-inline'.
//   - vendor origins (Stripe, Turnstile, ElevenLabs, Google/Apple, the blob host) exist only under profile 'prod'; the local edge has none.
//   - every API prefix is forwarded by exact allow-list per origin; any other /api/* path is a 404 problem+json at the edge (no CORS anywhere).
//   - `/p/*` on pay. is rewritten to a static shell by the edge and never proxied: the parent token cannot reach an upstream or an access log.
import { readFileSync } from 'node:fs';

/** @typedef {'local' | 'prod'} Profile */
/** @typedef {'public' | 'pay' | 'app' | 'ops'} OriginKey */
/**
 * @typedef {{
 *   upstream: 'core' | 'ops-api',
 *   exact?: string[], prefix?: string[],
 *   exceptExact?: string[], exceptPrefix?: string[],
 * }} ApiRule
 * `prefix: ['/api/v1/pay']` forwards `/api/v1/pay` and `/api/v1/pay/*` (a path-segment boundary, never `/api/v1/payments`).
 */

export const ORIGIN_KEYS = /** @type {const} */ (['public', 'pay', 'app', 'ops']);

/** The registrable domain per profile. The local one is a `.localhost` name: Chromium treats it as loopback and a secure context (E-1). */
export const DOMAIN = { local: 'prometheusedu.localhost', prod: 'prometheusedu.eu' };

const API = '/api/v1';

/**
 * ADR-S-T8-04: every browser origin answers the deployment's public config at this path, never cached (a promoted image must never be
 * served a stale config). The local profile serves the file from the origin's own root (the harness writes it into a TEST build root);
 * the production edge renders it at start (`renderRuntimeConfigScript` of @prometheus/runtime-config) and names its directory with the
 * `runtimeConfigRoot` render option.
 */
export const RUNTIME_CONFIG = { path: '/runtime-config.js', cacheControl: 'no-store' };

/** Path of the pinned inline-hash source the CSP builder and the Astro build gate share. */
export const INLINE_HASHES_FILE = new URL('../../apps/web-public/csp/inline-hashes.json', import.meta.url);

/** @returns {{ 'script-src': string[], 'style-src': string[] }} */
export function readInlineHashes() {
  return JSON.parse(readFileSync(INLINE_HASHES_FILE, 'utf8'));
}

/** The same-origin-only base every origin starts from (support/csp.ts in tests/e2e-web states the identical policy for the probe servers). */
const CSP_BASE = {
  'default-src': ["'self'"],
  'img-src': ["'self'"],
  'font-src': ["'self'"],
  'connect-src': ["'self'"],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'frame-ancestors': ["'none'"],
  'form-action': ["'self'"],
};

/**
 * ADR-S-T7-24: the browser's voice client talks to ONE ElevenLabs residency, chosen by the server (`voice_region` of `POST /intake/sessions`, derived from
 * ELEVENLABS_BASE_URL), so the app. CSP carries exactly one of these sets: the LiveKit signalling host plus the API pair. [ASSUMPTION: the EU residency hosts are
 * ElevenLabs' documented ones; verified live in T8.] No jsdelivr / CDN origin exists in any set (the SDK's libsamplerate fallback can never load).
 * @type {Readonly<Record<'GLOBAL' | 'EU', string[]>>}
 */
export const VOICE_CONNECT = {
  GLOBAL: [
    'https://livekit.rtc.elevenlabs.io',
    'wss://livekit.rtc.elevenlabs.io',
    'https://api.elevenlabs.io',
    'wss://api.elevenlabs.io',
  ],
  EU: [
    'https://livekit.rtc.eu.residency.elevenlabs.io',
    'wss://livekit.rtc.eu.residency.elevenlabs.io',
    'https://api.eu.residency.elevenlabs.io',
    'wss://api.eu.residency.elevenlabs.io',
  ],
};

/**
 * The local profile's blob origin: the MinIO API the host-run core presigns against (compose publishes it on 127.0.0.1:9000, `MINIO_PORT`). The local app. CSP carries it so the browser upload pipeline
 * (PUT of a presigned URL) runs in the journeys; MinIO's CORS answers for the local app. origin only (deploy/compose/compose.yaml `MINIO_API_CORS_ALLOW_ORIGIN`). The prod profile never carries it: its blob
 * origin is the `blobOrigin` render option and nothing else.
 */
export const LOCAL_BLOB_ORIGIN = 'http://localhost:9000';

const STRIPE = {
  'script-src': ['https://js.stripe.com'],
  'frame-src': ['https://js.stripe.com', 'https://hooks.stripe.com'],
  'connect-src': ['https://api.stripe.com'],
};

/**
 * Which vendor capabilities the deployment has on (the same toggles the core reads: `PAYMENTS`, `TURNSTILE`, `GOOGLE_OIDC`, `APPLE_OIDC`, `VOICE`). A capability that is off adds NO origin to the CSP:
 * a rehearsal stack names no Stripe, Cloudflare, Google, Apple or ElevenLabs host. The default (everything on) is the full production policy of ADR-09.
 * @typedef {{ stripe: boolean, turnstile: boolean, google: boolean, apple: boolean, voice: boolean }} Vendors
 */
/** @type {Vendors} */
export const ALL_VENDORS = Object.freeze({
  stripe: true,
  turnstile: true,
  google: true,
  apple: true,
  voice: true,
});

/**
 * Vendor additions, prod profile only [ASSUMPTION: origins per each vendor's published CSP guidance; the exact list is re-verified in T8].
 * `blob` is the presigned-upload host and comes from the render options (it is an infrastructure name, not a constant).
 * @type {Record<OriginKey, (opts: { blobOrigin?: string, voiceRegion?: string, vendors: Vendors }) => Record<string, string[]>>}
 */
const VENDOR = {
  public: () => ({}),
  pay: ({ vendors }) => (vendors.stripe ? STRIPE : {}),
  app: ({ blobOrigin, voiceRegion, vendors }) => {
    if (blobOrigin === undefined)
      throw new Error("profile 'prod' needs blobOrigin for the app. CSP (presigned upload host)");
    // the residency is only meaningful (and only required) when the voice agent is on
    if (vendors.voice && (voiceRegion === undefined || !Object.hasOwn(VOICE_CONNECT, voiceRegion)))
      throw new Error(
        "profile 'prod' needs voiceRegion GLOBAL or EU for the app. CSP (ElevenLabs residency, ADR-S-T7-24)",
      );
    const scripts = [
      ...(vendors.stripe ? STRIPE['script-src'] : []),
      ...(vendors.turnstile ? ['https://challenges.cloudflare.com'] : []),
      ...(vendors.google ? ['https://accounts.google.com/gsi/client'] : []),
      ...(vendors.apple ? ['https://appleid.cdn-apple.com'] : []),
    ];
    const frames = [
      ...(vendors.stripe ? STRIPE['frame-src'] : []),
      ...(vendors.turnstile ? ['https://challenges.cloudflare.com'] : []),
      ...(vendors.google ? ['https://accounts.google.com/gsi/'] : []),
    ];
    const connect = [
      ...(vendors.stripe ? STRIPE['connect-src'] : []),
      ...(vendors.voice ? VOICE_CONNECT[/** @type {'GLOBAL' | 'EU'} */ (voiceRegion)] : []),
      ...(vendors.google ? ['https://accounts.google.com/gsi/'] : []),
      ...(vendors.apple ? ['https://appleid.apple.com'] : []),
      blobOrigin,
    ];
    return {
      ...(scripts.length > 0 ? { 'script-src': scripts } : {}),
      ...(frames.length > 0 ? { 'frame-src': frames } : {}),
      'connect-src': connect,
    };
  },
  ops: () => ({}),
};

/** Segment-bounded prefixes of the student API (ADR-10 "app. student API set"): everything a signed-in student's SPA calls, nothing else. */
const STUDENT_PREFIXES = [
  'auth',
  'profile',
  'account',
  'me',
  'intake',
  'matches',
  'cart',
  'orders',
  'credits',
  'applications',
  'documents',
  'vault',
  'handover',
  'essay-reviews',
  'counselor',
  'feedback',
].map((segment) => `${API}/${segment}`);

/**
 * @type {Record<OriginKey, {
 *   label: string, subdomain: string, root: string, spa: boolean, hashes: boolean, referrerPolicy: string, permissionsPolicy: string, htmlCache: string,
 *   robots: boolean, api: ApiRule[], ssr?: { prefix: string[] }, shell?: { match: string, file: string, assets: string[] }, immutableAssets: string[], entry?: boolean,
 * }>}
 */
export const MATRIX = {
  public: {
    label: 'apex (marketing, legal, SEO wiki)',
    subdomain: '',
    root: '/srv/public',
    spa: false,
    hashes: true,
    referrerPolicy: 'strict-origin-when-cross-origin',
    permissionsPolicy: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    htmlCache: 'no-cache',
    robots: true,
    api: [{ upstream: 'core', exact: [`${API}/telemetry/events`], prefix: [`${API}/public`, `${API}/wiki`] }],
    // wiki pages are the only server-rendered routes (ADR-03); the rest of the apex is prerendered files
    ssr: { prefix: ['/az/wiki', '/ru/wiki', '/en/wiki'] },
    immutableAssets: ['/_astro/*'],
    // ADR-S-T7-22: the bare `/` of the apex is the localized entry (302 by country and Accept-Language), nothing else is redirected
    entry: true,
  },
  pay: {
    label: 'pay. (parent payment page)',
    subdomain: 'pay',
    root: '/srv/public',
    spa: false,
    hashes: true,
    // the parent token lives in the /p/<token> path: no Referer may ever carry it (MED-1)
    referrerPolicy: 'no-referrer',
    permissionsPolicy: 'camera=(), microphone=(), geolocation=(), payment=(self), usb=(), interest-cohort=()',
    htmlCache: 'no-store',
    robots: false,
    api: [
      {
        upstream: 'core',
        exact: [`${API}/telemetry/parent-session`, `${API}/telemetry/events`],
        prefix: [`${API}/pay`, `${API}/feedback/parent`],
      },
    ],
    // `/p/<token>` is rewritten to the static shell (a prerendered file of web-public, ADR-03); the shell's own assets are the only other files
    shell: { match: '/p/*', file: '/pay/index.html', assets: ['/pay/*', '/_astro/*'] },
    immutableAssets: ['/_astro/*'],
  },
  app: {
    label: 'app. (student SPA)',
    subdomain: 'app',
    root: '/srv/app',
    spa: true,
    hashes: false,
    referrerPolicy: 'strict-origin-when-cross-origin',
    permissionsPolicy:
      'camera=(), microphone=(self), geolocation=(), payment=(self), usb=(), interest-cohort=()',
    htmlCache: 'no-cache',
    robots: false,
    api: [
      {
        upstream: 'core',
        exact: [`${API}/telemetry/events`],
        prefix: STUDENT_PREFIXES,
        // a parent's feedback and telemetry session belong to pay.; the student origin never carries them
        exceptPrefix: [`${API}/feedback/parent`],
      },
    ],
    immutableAssets: ['/assets/*'],
  },
  ops: {
    label: 'ops. (back-office SPA, passkey origin)',
    subdomain: 'ops',
    root: '/srv/ops',
    spa: true,
    hashes: false,
    referrerPolicy: 'no-referrer',
    permissionsPolicy:
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=(), publickey-credentials-get=(self), publickey-credentials-create=(self)',
    htmlCache: 'no-store',
    robots: false,
    // the ONLY origin that reaches the ops-api process; /api/v1/admin/* is a 404 on every other origin (ADR-10)
    api: [{ upstream: 'ops-api', prefix: [`${API}/admin`] }],
    immutableAssets: ['/assets/*'],
  },
};

/**
 * @param {OriginKey} origin
 * @param {Profile} profile
 * @param {{ blobOrigin?: string, voiceRegion?: string, vendors?: Vendors }} opts
 * @param {{ 'script-src': string[], 'style-src': string[] }} hashes
 * @returns {Array<[string, string[]]>} the CSP directives of one origin, in emission order
 */
function directives(origin, profile, opts, hashes) {
  const entry = MATRIX[origin];
  /** @type {Record<string, string[]>} */
  const merged = { ...CSP_BASE };
  merged['script-src'] = ["'self'", ...(entry.hashes ? hashes['script-src'] : [])];
  merged['style-src'] = ["'self'", ...(entry.hashes ? hashes['style-src'] : [])];
  if (profile === 'prod') {
    for (const [directive, sources] of Object.entries(
      VENDOR[origin]({ ...opts, vendors: opts.vendors ?? ALL_VENDORS }),
    )) {
      // a vendor `frame-src` has no base entry: iframes fall back to default-src 'self', which Stripe/Turnstile would not satisfy
      merged[directive] = [
        ...(merged[directive] ?? (directive === 'frame-src' ? ["'self'"] : [])),
        ...sources,
      ];
    }
    merged['upgrade-insecure-requests'] = [];
  } else if (origin === 'app') {
    merged['connect-src'] = [...(merged['connect-src'] ?? []), LOCAL_BLOB_ORIGIN];
  }
  return Object.entries(merged);
}

/**
 * The origins the `payment` permission is delegated to in the prod profile: Apple Pay / Google Pay run inside Stripe's cross-origin Payment Element iframe, and `payment=(self)` alone
 * withholds the permission from it [ASSUMPTION: Stripe's published Permissions-Policy guidance names js.stripe.com; re-verified in T8]. The local profile has no vendor frame and stays `(self)`.
 */
export const PAYMENT_DELEGATES = ['https://js.stripe.com'];

/**
 * @param {OriginKey} origin
 * @param {Profile} profile
 * @param {{ vendors?: Vendors }} [opts] with Stripe off the payment permission is not delegated to a Stripe frame that is never loaded
 * @returns {string} the Permissions-Policy header value of one origin
 */
export function permissionsPolicyFor(origin, profile, opts = {}) {
  const value = MATRIX[origin].permissionsPolicy;
  if (profile !== 'prod' || !value.includes('payment=(self)') || opts.vendors?.stripe === false) return value;
  return value.replace(
    'payment=(self)',
    `payment=(self ${PAYMENT_DELEGATES.map((o) => `"${o}"`).join(' ')})`,
  );
}

/**
 * @param {OriginKey} origin
 * @param {Profile} profile
 * @param {{ blobOrigin?: string, voiceRegion?: string, vendors?: Vendors, hashes?: { 'script-src': string[], 'style-src': string[] } }} [opts]
 * @returns {string} the Content-Security-Policy header value
 */
export function cspFor(origin, profile, opts = {}) {
  const hashes = opts.hashes ?? readInlineHashes();
  return directives(origin, profile, opts, hashes)
    .map(([name, sources]) => [name, ...sources].join(' '))
    .join('; ');
}

/**
 * HSTS is sent by the prod profile except on a `localhost` edge: the browser keeps it per HOST (not per port), so `includeSubDomains` on `prometheusedu.localhost` would turn
 * the plain-http dev edge (`pnpm edge:up`, the same names) into a redirect to a port nothing listens on.
 * @param {Profile} profile @param {{ hsts?: boolean }} [opts]
 * @returns {Record<string, string>} headers every response of every origin carries (static, proxied and edge-generated)
 */
export function commonHeaders(profile, opts = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...(profile === 'prod' && opts.hsts !== false
      ? { 'Strict-Transport-Security': 'max-age=63072000; includeSubDomains' }
      : {}),
  };
}

/** @param {string} subdomain @param {string} domain `''` is the apex */
export const hostFor = (subdomain, domain) => (subdomain === '' ? domain : `${subdomain}.${domain}`);

/** @param {OriginKey} origin @param {string} domain the `host` an origin answers on under any registrable domain, e.g. `pay.example.eu` */
export const hostOfDomain = (origin, domain) => hostFor(MATRIX[origin].subdomain, domain);

/** @param {OriginKey} origin @param {Profile} profile the `host` an origin answers on, e.g. `pay.prometheusedu.localhost` */
export const hostOf = (origin, profile) => hostOfDomain(origin, DOMAIN[profile]);

/**
 * The bytes that must never reach an access log: parent tokens in `/p/<token>` and mailbox tokens in `/public/unsubscribe/<token>`, and the whole QUERY STRING of a back-office
 * request (`/api/v1/admin/...?<query>`: a search term is a person; the back-office sends none in a URL, this is defence in depth for the day one does). One regexp, applied to the
 * logged request URI by the renderer: the first group is what stays, everything after it is replaced.
 */
export const LOG_REDACT = {
  pattern: '^((?:/p/|/api/v1/public/unsubscribe/)|(?:/api/v1/admin/[^?]*[?])).*',
  replacement: '$1[REDACTED]',
};

/**
 * ADR-S-T7-22 localized entry: the bare apex `/` is answered by the EDGE with a 302 to `/az/`, `/ru/` or `/en/`; every other URL is never redirected (the URL locale is the state).
 * Precedence, first match wins: (1) an explicit locale URL is not `/`, so never here; (2) country AZ -> az; (3) no Accept-Language -> az (x-default: crawlers without UA sniffing);
 * (4) the first Accept-Language tag whose primary subtag is az / ru / en and that is ACCEPTABLE (`q=0` means "not acceptable": `ru;q=0` is skipped); (5) country in `ruCountries` -> ru; (6) en. No cookie, storage, Referer or User-Agent is read.
 * The `ruCountries` list is [DERIVED] from marketing/04 section 1.1 (CIS plus Armenia, Moldova); GE and UA -> en is an [ASSUMPTION] pending marketing.
 */
export const ENTRY = {
  path: '/',
  default: 'az',
  countryToLocale: { AZ: 'az' },
  ruCountries: ['RU', 'BY', 'KZ', 'KG', 'TJ', 'TM', 'UZ', 'AM', 'MD'],
  fallback: 'en',
  acceptLanguage: ['az', 'ru', 'en'],
};

/** The request header that carries the visitor's ISO country: the local profile reads `X-Edge-Country` (a test sets it); prod takes the name of the T8 edge's geo header as a render option. */
export const COUNTRY_HEADER = { local: 'X-Edge-Country' };

/** The weight grammar of RFC 9110 (`q=0`, `q=0.0`..`q=0.000` is "not acceptable"; `q=1[.000]` or `q=0.xxx` with a non-zero digit is a preference): the same two shapes the rendered Caddy matchers spell out. */
const Q_ZERO = /^;\s*q\s*=\s*0(?:\.0{0,3})?\s*$/i;
const Q_POSITIVE = /^;\s*q\s*=\s*(?:1(?:\.0{0,3})?|0\.\d{0,2}[1-9]\d{0,2})\s*$/i;

/**
 * The reference decision of the entry (the oracle the edge specs and the unit test compare the rendered Caddy matchers with).
 * @param {{ country?: string | null, acceptLanguage?: string | null }} request
 * @returns {'az' | 'ru' | 'en'}
 */
export function entryLocale({ country = null, acceptLanguage = null }) {
  const iso = (country ?? '').trim().toUpperCase();
  if (ENTRY.countryToLocale[iso] !== undefined) return /** @type {'az'} */ (ENTRY.countryToLocale[iso]);
  const header = (acceptLanguage ?? '').trim();
  if (header === '') return /** @type {'az'} */ (ENTRY.default);
  for (const tag of header.split(',')) {
    const cut = tag.indexOf(';');
    const params = cut < 0 ? '' : tag.slice(cut);
    const primary = (cut < 0 ? tag : tag.slice(0, cut)).trim().split('-')[0]?.toLowerCase() ?? '';
    if (!ENTRY.acceptLanguage.includes(primary)) continue;
    if (Q_ZERO.test(params)) continue;
    if (params.trim() === '' || Q_POSITIVE.test(params)) return /** @type {'az' | 'ru' | 'en'} */ (primary);
    break; // a supported language with parameters that are not a weight: the rendered matcher stops here too, so the two never disagree
  }
  return ENTRY.ruCountries.includes(iso) ? 'ru' : /** @type {'en'} */ (ENTRY.fallback);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The three hosts that are not browser origins (ADR-S-T8-07: seven hosts), and the rules every host shares in the production profile.
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/**
 * `hooks.` forwards ONLY these vendor webhooks (all POST, all authenticated by the vendor's own signature on the raw body) to the core, nothing else. The list is the core's route table:
 * `tests/e2e-web/fitness/edge-matrix.test.ts` compares it with the `/api/v1/webhooks/...` paths declared in `apps/core/src`, so a new webhook that is not listed here fails a test.
 */
export const WEBHOOK_PATHS = Object.freeze({
  exact: Object.freeze([
    `${API}/webhooks/stripe`,
    `${API}/webhooks/email/events`,
    `${API}/webhooks/telegram`,
    `${API}/webhooks/elevenlabs/post-call`,
  ]),
  /** `/api/v1/webhooks/elevenlabs/tools/<tool>`: one segment, the tool name */
  prefix: Object.freeze([`${API}/webhooks/elevenlabs/tools`]),
});

/** A webhook body is a JSON event: 1 MiB is generous (ADR-S-T8-07); a larger one is a 413 at the edge and never reaches the core. */
export const WEBHOOK_MAX_BODY_BYTES = 1_048_576;

/** The registered subdomains of the three non-origin hosts. */
export const EXTRA_HOSTS = Object.freeze({ hooks: 'hooks', blob: 'blob', www: 'www' });

/**
 * Paths no outside client may reach on ANY host, answered 404 by the edge itself: liveness and readiness are for the orchestrator on the container's own network (R1 early read M-9: `/readyz` is
 * unauthenticated and makes backend calls), and the dev routes do not exist in a production image (the `dev` subtree of the API prefix, see PRIVATE_PATHS). Caddy's `path` matcher is case-insensitive, and `%2e`-style tricks are
 * refused earlier by the unsafe-path guard.
 */
export const PRIVATE_PATHS = Object.freeze([
  '/readyz',
  '/readyz/*',
  '/healthz',
  '/healthz/*',
  `${API}/dev`,
  `${API}/dev/*`,
]);

/**
 * Request headers a client can never be believed about: the edge deletes them on every request of every host and then writes the two it owns (`x-prom-client-ip`, `x-prom-country`).
 * Caddy deletes by pattern. The test-hook prefix is spelled from parts (as `LOCAL_FAKE_KEYS` is): its bytes must not appear in any file of a production image (`IMAGE_TEST_HOOK`).
 */
export const STRIPPED_REQUEST_HEADERS = Object.freeze([
  'X-Prom-*',
  `X-${'Test'}-*`,
  'X-Forwarded-*',
  'X-Edge-*',
  'CF-*',
  'Forwarded',
  'X-Real-Ip',
  'True-Client-Ip',
]);

/** The cf-* headers the edge reads from a trusted peer (and only those). */
export const CF_COUNTRY_HEADER = 'CF-IPCountry';
export const CF_CLIENT_IP_HEADER = 'CF-Connecting-IP';
/** An ISO alpha-2 country or Tor's `T1`; Cloudflare's `XX` ("unknown") is not a country and is excluded where the matcher is built. */
export const COUNTRY_VALUE = '^(?:T1|[A-Z]{2})$';

/** The marker of a rehearsal stack on every response (ENG-T8 section 1.2 item 3c): the web apps show the banner from the runtime config; the header is for tools and operators. */
export const VENDOR_MODE_HEADER = Object.freeze({ name: 'X-Prometheus-Vendor-Mode', rehearsal: 'REHEARSAL' });

/**
 * The production access log. Tokens and secrets never reach a log line: the whole query string of EVERY request (signed blob URLs carry `X-Amz-Signature`, magic links and OAuth
 * callbacks carry codes), the `/p/<token>` and unsubscribe paths, cookies, credentials and the vendor webhook signatures.
 */
export const LOG_REDACT_PROD = {
  pattern: '^((?:/p/|/api/v1/public/unsubscribe/)|(?:[^?]*[?])).*',
  replacement: '$1[REDACTED]',
};
export const LOG_DELETED_HEADERS = Object.freeze([
  'Referer',
  'Cookie',
  'Authorization',
  'Stripe-Signature',
  'Svix-Signature',
  'X-Telegram-Bot-Api-Secret-Token',
]);

/** Every name the production edge serves under a domain: the four origins, then `hooks.`, `blob.`, `www.`. @param {string} domain @returns {string[]} */
export const servedHosts = (domain) => [
  ...ORIGIN_KEYS.map((key) => hostOfDomain(key, domain)),
  ...Object.values(EXTRA_HOSTS).map((sub) => hostFor(sub, domain)),
];
