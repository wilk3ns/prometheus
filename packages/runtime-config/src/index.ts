/**
 * Runtime public config (ADR-S-T8-04, A1 H-1): one web image serves every target, so nothing deployment-specific is inlined at build.
 * The edge serves `/runtime-config.js` on every browser origin (`Cache-Control: no-store`), rendered at container start by
 * `renderRuntimeConfigScript`; each page loads it as its first blocking same-origin script (CSP stays `script-src 'self'`) and the app
 * reads it with `readRuntimeConfig`. A missing or invalid file throws `RuntimeConfigError`: the caller shows its transport-failure state,
 * there are no defaults.
 *
 * Everything here is public (origins, client ids, publishable keys); nothing secret may ever be a field. One file with no imports and only
 * erasable TypeScript, so the edge's Node entry can load it as is.
 */

export interface RuntimeOrigins {
  /** The apex: landing, legal pages, SEO wiki. */
  readonly site: string;
  readonly app: string;
  readonly pay: string;
  readonly ops: string;
  /** The presigned object store a document PUT / read link may reach. */
  readonly blob: string;
}

export type VendorMode = 'live' | 'rehearsal';

export interface RuntimeConfig {
  readonly v: 1;
  /** The registrable domain: the apex host, and `app.` / `pay.` / `ops.` under it. */
  readonly domain: string;
  readonly origins: RuntimeOrigins;
  readonly vendorMode: VendorMode;
  /** `null`: the provider is off (its sign-in button is hidden). */
  readonly googleClientId: string | null;
  readonly appleClientId: string | null;
  /** `null` only in rehearsal (Turnstile off, A1 H-1); `null` with `live` is invalid. */
  readonly turnstileSiteKey: string | null;
  /** `null`: payments are off (the card form shows its unavailable state). */
  readonly stripePublishableKey: string | null;
  /** `false`: Stage 1 runs as the silent chat. */
  readonly voice: boolean;
  /** The bot's username without `@`; `null`: Telegram is off. */
  readonly telegramBot: string | null;
}

/** The global `/runtime-config.js` assigns. */
export const RUNTIME_GLOBAL = '__PROMETHEUS_RUNTIME__';

/** The path every origin serves the file on. */
export const RUNTIME_CONFIG_PATH = '/runtime-config.js';

export type RuntimeConfigFailure = 'missing' | 'invalid';

export class RuntimeConfigError extends Error {
  override readonly name = 'RuntimeConfigError';
  readonly reason: RuntimeConfigFailure;
  /** The offending field (`origins.app`, `turnstileSiteKey`, ...); never its value. */
  readonly field: string | null;
  constructor(reason: RuntimeConfigFailure, field: string | null = null) {
    super(field === null ? `runtime config ${reason}` : `runtime config ${reason}: ${field}`);
    this.reason = reason;
    this.field = field;
  }
}

const KEYS = [
  'v',
  'domain',
  'origins',
  'vendorMode',
  'googleClientId',
  'appleClientId',
  'turnstileSiteKey',
  'stripePublishableKey',
  'voice',
  'telegramBot',
] as const;
const ORIGIN_KEYS = ['site', 'app', 'pay', 'ops', 'blob'] as const;
/** The subdomain each browser origin lives on under `domain` (the 4-origin layout). */
const SUBDOMAIN = { site: '', app: 'app.', pay: 'pay.', ops: 'ops.' } as const;

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
/** A bare origin: lowercase scheme and host, optional port, nothing after it. */
const ORIGIN = /^(https?):\/\/([a-z0-9.-]+)(?::(\d{1,5}))?$/;
/** Plain http only on a loopback name (the local edge, the dev server, the local object store). */
const LOOPBACK = /^(?:localhost|127\.0\.0\.1|(?:[a-z0-9-]+\.)*localhost)$/;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/;
const TURNSTILE_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const STRIPE_KEY = /^pk_(?:test|live)_[A-Za-z0-9]{1,247}$/;
/** A Telegram bot username: 5-32 characters, ends in `bot`. */
const TELEGRAM_BOT = /^[A-Za-z][A-Za-z0-9_]{1,28}[Bb][Oo][Tt]$/;

/** A plain object of any realm (an `Object.prototype` whose own prototype is null, or none): no class instance, array or exotic. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (Object.prototype.toString.call(value) !== '[object Object]') return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

/** Exactly these own keys, no more, no fewer (a typo or a stray secret is invalid, never ignored). */
function exactKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const own = Object.keys(value);
  for (const key of own) if (!keys.includes(key)) throw new RuntimeConfigError('invalid', path + key);
  for (const key of keys) if (!Object.hasOwn(value, key)) throw new RuntimeConfigError('invalid', path + key);
}

function origin(value: unknown, field: string, host?: string): string {
  if (typeof value !== 'string') throw new RuntimeConfigError('invalid', field);
  const m = ORIGIN.exec(value);
  if (m === null) throw new RuntimeConfigError('invalid', field);
  const [, scheme, name = '', port] = m;
  if (scheme === 'http' && !LOOPBACK.test(name)) throw new RuntimeConfigError('invalid', field);
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535 || port.startsWith('0')))
    throw new RuntimeConfigError('invalid', field);
  if (host !== undefined && name !== host) throw new RuntimeConfigError('invalid', field);
  return value;
}

function nullable(value: unknown, shape: RegExp, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !shape.test(value)) throw new RuntimeConfigError('invalid', field);
  return value;
}

/**
 * Validates an untrusted value as a `RuntimeConfig` and returns a deep-frozen copy. Throws `RuntimeConfigError('invalid', field)`.
 * Rules: exact key sets; `v` is 1; origins are bare, `https` (plain `http` only on a loopback name), and `site`/`app`/`pay`/`ops` sit on
 * `domain` and its three subdomains; vendor identifiers have their vendor's public shape; `turnstileSiteKey` is `null` only in rehearsal.
 */
export function parseRuntimeConfig(value: unknown): RuntimeConfig {
  if (!isPlainObject(value)) throw new RuntimeConfigError('invalid', null);
  exactKeys(value, KEYS, '');
  if (value['v'] !== 1) throw new RuntimeConfigError('invalid', 'v');
  const domain = value['domain'];
  if (typeof domain !== 'string' || !DOMAIN.test(domain)) throw new RuntimeConfigError('invalid', 'domain');
  const raw = value['origins'];
  if (!isPlainObject(raw)) throw new RuntimeConfigError('invalid', 'origins');
  exactKeys(raw, ORIGIN_KEYS, 'origins.');
  const origins: RuntimeOrigins = Object.freeze({
    site: origin(raw['site'], 'origins.site', SUBDOMAIN.site + domain),
    app: origin(raw['app'], 'origins.app', SUBDOMAIN.app + domain),
    pay: origin(raw['pay'], 'origins.pay', SUBDOMAIN.pay + domain),
    ops: origin(raw['ops'], 'origins.ops', SUBDOMAIN.ops + domain),
    blob: origin(raw['blob'], 'origins.blob'),
  });
  const vendorMode = value['vendorMode'];
  if (vendorMode !== 'live' && vendorMode !== 'rehearsal')
    throw new RuntimeConfigError('invalid', 'vendorMode');
  const turnstileSiteKey = nullable(value['turnstileSiteKey'], TURNSTILE_KEY, 'turnstileSiteKey');
  // A1 H-1: Turnstile may be off only in rehearsal
  if (turnstileSiteKey === null && vendorMode === 'live')
    throw new RuntimeConfigError('invalid', 'turnstileSiteKey');
  const voice = value['voice'];
  if (typeof voice !== 'boolean') throw new RuntimeConfigError('invalid', 'voice');
  return Object.freeze({
    v: 1,
    domain,
    origins,
    vendorMode,
    googleClientId: nullable(value['googleClientId'], CLIENT_ID, 'googleClientId'),
    appleClientId: nullable(value['appleClientId'], CLIENT_ID, 'appleClientId'),
    turnstileSiteKey,
    stripePublishableKey: nullable(value['stripePublishableKey'], STRIPE_KEY, 'stripePublishableKey'),
    voice,
    telegramBot: nullable(value['telegramBot'], TELEGRAM_BOT, 'telegramBot'),
  });
}

/** Reads and validates what `/runtime-config.js` assigned. Throws `RuntimeConfigError('missing')` when the file never ran. */
export function readRuntimeConfig(scope: object = globalThis): RuntimeConfig {
  const value: unknown = (scope as Record<string, unknown>)[RUNTIME_GLOBAL];
  if (value === undefined) throw new RuntimeConfigError('missing');
  return parseRuntimeConfig(value);
}

/**
 * A JSON value as a JavaScript literal that is safe in any context a script's text may end up in: `<`, `>` and `&` (no `</script>`, no
 * `<!--`), and U+2028 / U+2029 (line terminators before ES2019) are written as `\u` escapes. JSON is a subset of JavaScript, so the result
 * evaluates back to exactly the value.
 */
export function scriptLiteral(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('not a JSON value');
  return json.replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The bytes of `/runtime-config.js` for one deployment: ONE frozen assignment (the nested `origins` frozen too). The values are validated
 * first, so an edge can never serve a file the apps would refuse.
 */
export function renderRuntimeConfigScript(values: unknown): string {
  const config = parseRuntimeConfig(values);
  const fields = KEYS.map((key) =>
    key === 'origins'
      ? `${scriptLiteral(key)}:Object.freeze(${scriptLiteral(config.origins)})`
      : `${scriptLiteral(key)}:${scriptLiteral(config[key])}`,
  );
  return `globalThis.${RUNTIME_GLOBAL}=Object.freeze({${fields.join(',')}});\n`;
}

/**
 * web-public prerenders with these placeholder origins (canonical, hreflang, sitemap, the CTAs into app.): `https://site.invalid` and its
 * `app.` / `pay.` / `ops.` subdomains (RFC 6761 `.invalid`, never resolvable). The edge substitutes them before its CSP hash pass.
 */
export const SITE_PLACEHOLDER = {
  site: 'https://site.invalid',
  app: 'https://app.site.invalid',
  pay: 'https://pay.site.invalid',
  ops: 'https://ops.site.invalid',
} as const;

/** A placeholder origin followed by anything that would extend its host or port is not the placeholder (`https://site.invalidx`). */
const PLACEHOLDER = /https:\/\/(?:(app|pay|ops)\.)?site\.invalid(?![A-Za-z0-9.:-])/g;

/** The four browser origins a prerendered page links to. */
export type BrowserOrigins = Pick<RuntimeOrigins, 'site' | 'app' | 'pay' | 'ops'>;

/** Validates the four browser origins as `parseRuntimeConfig` does (bare, https or loopback http, `app.`/`pay.`/`ops.` under the apex). */
function browserOrigins(value: BrowserOrigins): BrowserOrigins {
  const site = origin(value.site, 'origins.site');
  const host = ORIGIN.exec(site)?.[2] ?? '';
  return {
    site,
    app: origin(value.app, 'origins.app', SUBDOMAIN.app + host),
    pay: origin(value.pay, 'origins.pay', SUBDOMAIN.pay + host),
    ops: origin(value.ops, 'origins.ops', SUBDOMAIN.ops + host),
  };
}

/**
 * The browser origins of the 4-origin layout from the apex alone (`https://prometheusedu.eu` -> `https://app.prometheusedu.eu`, ...; same
 * scheme and port): for a server that is given only the site origin (the SSR wiki's `PUBLIC_SITE_ORIGIN`). Throws `RuntimeConfigError`.
 */
export function originsFromSite(site: string): BrowserOrigins {
  const m = ORIGIN.exec(site);
  if (m === null) throw new RuntimeConfigError('invalid', 'origins.site');
  const [, scheme = '', host = '', port] = m;
  const at = (sub: string): string => `${scheme}://${sub}${host}${port === undefined ? '' : `:${port}`}`;
  return browserOrigins({ site, app: at(SUBDOMAIN.app), pay: at(SUBDOMAIN.pay), ops: at(SUBDOMAIN.ops) });
}

/**
 * Replaces every placeholder origin in a prerendered or server-rendered text (HTML, XML, TXT) with the deployment's origin. Pure: the
 * edge's entry runs it on each file of its web root at start, then hashes inline blocks; the SSR wiki runs it on each page. The origins
 * are validated first, so a substitution can never write markup.
 */
export function substituteSitePlaceholders(text: string, origins: BrowserOrigins): string {
  const to = browserOrigins(origins);
  return text.replace(PLACEHOLDER, (_whole: string, sub: 'app' | 'pay' | 'ops' | undefined) =>
    sub === undefined ? to.site : to[sub],
  );
}

/** Does a text still hold a placeholder (the edge's and the IT's zero-`site.invalid` check)? */
export const hasSitePlaceholder = (text: string): boolean => text.includes('site.invalid');

/**
 * The REHEARSAL notice (ENG-T8 §1.2 item 3): an operator notice, not product copy. The word REHEARSAL stays English on every origin (it is
 * the same marker as the `X-Prometheus-Vendor-Mode` header); one plain sentence follows in the page's language.
 * [ASSUMPTION: wording pending design/UX review; no approved copy exists for this notice.]
 */
export const REHEARSAL_NOTICE = {
  en: 'This is a rehearsal environment: nothing done here is real.',
  ru: 'Это репетиционная среда: всё, что здесь происходит, не по-настоящему.',
  az: 'Bu, məşq mühitidir: burada edilən heç nə real deyil.',
} as const;

type NoticeLocale = keyof typeof REHEARSAL_NOTICE;
const noticeLocale = (lang: string): NoticeLocale => {
  const base = lang.toLowerCase().split('-')[0];
  return base === 'az' || base === 'ru' ? base : 'en';
};

/** The banner's marker attribute (tests and the one-banner rule). */
export const REHEARSAL_BANNER_ATTR = 'data-prometheus-rehearsal';

/**
 * The banner's height, as a custom property on `<html>` (absent in live). A page whose root is sized to the viewport (`100dvh`) or fixed
 * to it subtracts it (`var(--prometheus-rehearsal-offset, 0px)`, 0 in live), so the banner never covers or clips the page.
 */
export const REHEARSAL_OFFSET_VAR = '--prometheus-rehearsal-offset';

/**
 * Shows the REHEARSAL banner when `config.vendorMode` is `rehearsal`; renders nothing in live. The banner is the first child of `<body>`,
 * in normal flow (it pushes the page down, never covers it), a labelled `aside` landmark, and follows `html[lang]` as the app switches
 * language. Its height is published as `REHEARSAL_OFFSET_VAR` for viewport-sized page roots. Styled through the CSSOM with brand token values (Amber 50 / Amber 700, 5.0:1), so it needs no stylesheet and no inline
 * `style` attribute (CSP `style-src 'self'`). Idempotent. Returns a function that removes it.
 */
export function mountRehearsalBanner(config: RuntimeConfig, doc: Document = document): () => void {
  if (config.vendorMode !== 'rehearsal') return () => undefined;
  const existing = doc.querySelector(`[${REHEARSAL_BANNER_ATTR}]`);
  if (existing !== null) return () => existing.remove();
  const banner = doc.createElement('aside');
  banner.setAttribute(REHEARSAL_BANNER_ATTR, '');
  banner.setAttribute('aria-label', 'REHEARSAL');
  const word = doc.createElement('strong');
  word.lang = 'en';
  word.textContent = 'REHEARSAL';
  const sentence = doc.createElement('span');
  banner.append(word, ' ', sentence);
  const s = banner.style;
  s.setProperty('display', 'block');
  s.setProperty('margin', '0');
  s.setProperty('padding', '8px 16px');
  s.setProperty('background', 'var(--color-amber-50, #FFFBEB)');
  s.setProperty('color', 'var(--color-amber-700, #B45309)');
  s.setProperty('border-bottom', '1px solid var(--color-amber-700, #B45309)');
  s.setProperty('font', '500 0.875rem/1.4 var(--font-body, system-ui, sans-serif)');
  s.setProperty('text-align', 'center');
  s.setProperty('overflow-wrap', 'anywhere');
  word.style.setProperty('font-weight', '700');
  word.style.setProperty('letter-spacing', '0.08em');
  const sync = (): void => {
    const locale = noticeLocale(doc.documentElement.lang);
    sentence.lang = locale;
    sentence.textContent = REHEARSAL_NOTICE[locale];
  };
  sync();
  doc.body.prepend(banner);
  const root = doc.documentElement;
  const offset = (): void => root.style.setProperty(REHEARSAL_OFFSET_VAR, `${String(banner.offsetHeight)}px`);
  offset();
  const view = doc.defaultView;
  const Mutations = view?.MutationObserver;
  const language = Mutations === undefined ? null : new Mutations(sync);
  language?.observe(root, { attributes: true, attributeFilter: ['lang'] });
  // the sentence wraps differently per width and language: the published height follows the banner's own
  const Resize = view?.ResizeObserver;
  const size = Resize === undefined ? null : new Resize(offset);
  size?.observe(banner);
  return () => {
    language?.disconnect();
    size?.disconnect();
    root.style.removeProperty(REHEARSAL_OFFSET_VAR);
    banner.remove();
  };
}
