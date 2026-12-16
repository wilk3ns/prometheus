// Renders the edge matrix (matrix.mjs) as a Caddyfile. Pure: the same inputs always give the same bytes, so the committed local Caddyfile is
// checked for drift by a unit test and `pnpm edge:render --check`.
import {
  COUNTRY_HEADER,
  ENTRY,
  LOG_REDACT,
  LOG_REDACT_PROD,
  LOG_DELETED_HEADERS,
  MATRIX,
  PRIVATE_PATHS,
  RUNTIME_CONFIG,
  ORIGIN_KEYS,
  commonHeaders,
  cspFor,
  permissionsPolicyFor,
  hostOf,
  hostOfDomain,
  readInlineHashes,
} from './matrix.mjs';
import { LISTEN, resolveProdOptions } from './prod-options.mjs';
import { clientHeaderLines, globalOptions, proxyLines, routed, tlsLines } from './render-edge-security.mjs';
import { extraHostBlocks, vendorModeHeaders } from './render-extra-hosts.mjs';
import { indent, patterns, quote } from './caddy-text.mjs';

/**
 * @typedef {ReturnType<typeof resolveProdOptions>} Prod
 * @typedef {{
 *   profile: import('./matrix.mjs').Profile, prod: Prod | undefined,
 *   opts: { hashes: { 'script-src': string[], 'style-src': string[] }, blobOrigin?: string, voiceRegion?: string, runtimeConfigRoot?: string, vendors?: import('./matrix.mjs').Vendors },
 * }} Ctx
 */

const upstreamAddress = (/** @type {'core' | 'ops-api' | 'ssr'} */ name) =>
  ({
    core: 'host.docker.internal:{$CORE_UPSTREAM_PORT:8787}',
    'ops-api': 'host.docker.internal:{$OPS_UPSTREAM_PORT:8788}',
    ssr: 'host.docker.internal:{$SSR_UPSTREAM_PORT:7111}',
  })[name];

/**
 * The access log of every site: tokens, cookies, credentials and referers are removed BEFORE a byte is written (MED-1, ADR-S-T7-03).
 * Local: `X-Edge-Country`; production: the whole query string of every request, the vendor signatures, and every country header (the visitor's country is derived by the edge for ONE redirect and is never written down, ADR-S-T7-22).
 * @param {{ redact: { pattern: string, replacement: string }, requestHeaders: string[], responseHeaders: string[] }} log
 */
function logSnippet(log) {
  return [
    '(redacted_log) {',
    ...indent([
      'log {',
      ...indent([
        'output stdout',
        'format filter {',
        ...indent([
          'wrap json',
          'fields {',
          ...indent([
            `request>uri regexp ${quote(log.redact.pattern)} ${quote(log.redact.replacement)}`,
            ...log.requestHeaders.map((name) => `request>headers>${name} delete`),
            ...log.responseHeaders.map((name) => `resp_headers>${name} delete`),
          ]),
          '}',
        ]),
        '}',
      ]),
      '}',
    ]),
    '}',
  ];
}

const LOCAL_LOG = {
  redact: LOG_REDACT,
  // the visitor's country is derived by the edge for ONE redirect and is never written down (ADR-S-T7-22)
  requestHeaders: ['Referer', COUNTRY_HEADER.local, 'Cookie', 'Authorization'],
  responseHeaders: ['Set-Cookie'],
};

/** @param {Prod} prod */
const prodLog = (prod) => ({
  redact: LOG_REDACT_PROD,
  requestHeaders: [
    ...LOG_DELETED_HEADERS,
    // the visitor's country, as Cloudflare sent it and as the edge wrote it, is never logged
    'Cf-Ipcountry',
    'Cf-Connecting-Ip',
    prod.headers.country,
  ],
  responseHeaders: ['Set-Cookie'],
});

/** Plumbing the browser guard (tests/e2e-web/support/client-state.ts) needs on a real origin. Local profile only: no prod origin serves it. */
const guardHandlers = () => [
  'handle /__guard/storage-probe {',
  ...indent(['header Content-Type "text/plain; charset=utf-8"', 'respond "guard" 200']),
  '}',
  'handle /__guard-control/httponly-cookie {',
  ...indent([
    'header Content-Type "text/plain; charset=utf-8"',
    'header Set-Cookie "guard_control=1; HttpOnly; Path=/; SameSite=Strict"',
    'respond "guard" 200',
  ]),
  '}',
];

// Cache-Control of proxied responses is the upstream's (the core sets `no-store` on every API response, route-table.ts); the edge only owns static ones
function proxy(
  /** @type {Ctx} */ ctx,
  /** @type {'core' | 'ops-api' | 'ssr'} */ upstream,
  /** @type {boolean} */ stripReferer,
) {
  if (ctx.prod !== undefined) return proxyLines(ctx.prod, upstream, { stripReferer });
  if (!stripReferer) return [`reverse_proxy ${upstreamAddress(upstream)}`];
  return [
    `reverse_proxy ${upstreamAddress(upstream)} {`,
    // defence in depth for MED-1: the pay. document already sends `Referrer-Policy: no-referrer`; a Referer that reaches the edge anyway stops here
    ...indent(stripReferer ? ['header_up -Referer'] : []),
    '}',
  ];
}

/**
 * A tag of `Accept-Language` whose primary subtag is NOT az, ru or en (RE2 has no look-ahead, so the complement of the three is spelled out): any 1-letter or 3-8-letter primary,
 * `*`, or a 2-letter one that is none of the three.
 */
const OTHER_TAG =
  '\\s*(?:\\*|[a-z]|[a-z]{3,8}|[b-df-qs-z][a-z]|a[a-y]|e[a-mo-z]|r[a-tv-z])(?:-[a-z0-9]{1,8})*\\s*(?:;[^,]*)?,';
/** A tag of any language whose weight is zero (`;q=0`, `;q=0.0`..`;q=0.000`): RFC 9110 "not acceptable", so it is skipped like a language the entry does not serve. */
const ZERO_TAG = '\\s*(?:\\*|[a-z]{1,8})(?:-[a-z0-9]{1,8})*\\s*;\\s*q\\s*=\\s*0(?:\\.0{0,3})?\\s*,';
/** The weight of a tag the entry may choose: absent, or `q=1[.000]` / `q=0.xxx` with a non-zero digit. Mirrors `Q_POSITIVE` of the reference decision. */
const POSITIVE_Q = '(?:;\\s*q\\s*=\\s*(?:1(?:\\.0{0,3})?|0\\.\\d{0,2}[1-9]\\d{0,2})\\s*)?';
const ownTag = (/** @type {string} */ locale) => `\\s*${locale}(?:-[a-z0-9]{1,8})*\\s*${POSITIVE_Q}(?:,|$)`;

/**
 * The localized entry (ADR-S-T7-22): `302` of exact `/` to `/{locale}/` with the query kept. The matchers are the precedence, in order, inside a `route` (a bare `handle` would run
 * the directives in Caddy's own order and could let the redirect win over the headers or reorder two redirects). Cache-Control no-store and Vary make a cache key the two inputs.
 * @param {import('./matrix.mjs').Profile} profile @param {string | undefined} countryHeader
 */
function entryHandler(profile, countryHeader) {
  const country = profile === 'local' ? COUNTRY_HEADER.local : (countryHeader ?? '');
  const to = (/** @type {string} */ matcher, /** @type {string} */ locale) =>
    `redir ${matcher === '' ? '*' : matcher} /${locale}{uri} 302`;
  const ru = ENTRY.ruCountries.join('|');
  return [
    `@entry path ${ENTRY.path}`,
    'handle @entry {',
    ...indent([
      'route {',
      ...indent([
        'header >Cache-Control "no-store"',
        `header >Vary ${quote(`Accept-Language, ${country}`)}`,
        'header >X-Robots-Tag "noindex"',
        // 2 country AZ
        `@entry_country_az header_regexp ${country} (?i)^\\s*AZ\\s*$`,
        to('@entry_country_az', 'az'),
        // 3 no Accept-Language (absent or empty)
        "@entry_no_language expression `{http.request.header.Accept-Language} == ''`",
        to('@entry_no_language', 'az'),
        // 4 the first tag that is az / ru / en
        ...ENTRY.acceptLanguage.flatMap((locale) => [
          `@entry_language_${locale} header_regexp Accept-Language (?i)^(?:${OTHER_TAG}|${ZERO_TAG})*${ownTag(locale)}`,
          to(`@entry_language_${locale}`, locale),
        ]),
        // 5 country in the Russian-speaking list
        `@entry_country_ru header_regexp ${country} (?i)^\\s*(?:${ru})\\s*$`,
        to('@entry_country_ru', 'ru'),
        // 6 everyone else
        to('', ENTRY.fallback),
      ]),
      '}',
    ]),
    '}',
  ];
}

/** @param {import('./matrix.mjs').OriginKey} key @param {Ctx} ctx */
function siteBlock(key, ctx) {
  const { profile, prod, opts } = ctx;
  const origin = MATRIX[key];
  const root = prod?.roots[key] ?? origin.root;
  const stripReferer = origin.referrerPolicy === 'no-referrer';
  const countryHeader = prod === undefined ? COUNTRY_HEADER.local : prod.headers.country;
  const headers = {
    'Content-Security-Policy': cspFor(key, profile, opts),
    'Referrer-Policy': origin.referrerPolicy,
    'Permissions-Policy': permissionsPolicyFor(key, profile, opts),
    ...commonHeaders(profile, { hsts: prod === undefined ? undefined : prod.mode !== 'localhost' }),
    ...(origin.robots ? {} : { 'X-Robots-Tag': 'noindex, nofollow' }),
    ...(prod === undefined ? {} : vendorModeHeaders(prod)),
  };
  // site-level directives: they stay outside the production `route`
  const site = [
    ...(prod === undefined ? [] : [...tlsLines(prod), '']),
    'import redacted_log',
    '',
    // `>` defers the header to the moment the response is written, so an upstream (or a file handler) can never replace one of these
    'header {',
    ...indent(Object.entries(headers).map(([name, value]) => `>${name} ${quote(value)}`)),
    '}',
    '',
  ];
  const body = [
    // production: nothing a client sent about itself is believed, and the edge writes the two headers the core reads (clientHeaderLines)
    ...(prod === undefined ? [] : [...clientHeaderLines(prod, { setClientIp: true }), '']),
    // an allow-list is only as good as its path normalisation: dot segments and encoded dots/separators/NUL in the PATH (not the query) are refused outright
    "@unsafe expression `{http.request.uri}.matches('(?i)^[^?]*(/[.][.]?(/|$|[?])|%2e|%2f|%5c|%00)')`",
    'handle @unsafe {',
    ...indent(['respond "bad request" 400']),
    '}',
    // production: liveness, readiness and the dev routes are the orchestrator's, never a client's
    ...(prod === undefined
      ? guardHandlers()
      : [
          `@private path ${PRIVATE_PATHS.join(' ')}`,
          'handle @private {',
          ...indent(['respond "not found" 404']),
          '}',
        ]),
  ];

  for (const [index, rule] of origin.api.entries()) {
    const name = `@api_${key}_${String(index)}`;
    const except = patterns({ exact: rule.exceptExact, prefix: rule.exceptPrefix });
    body.push(
      `${name} {`,
      ...indent([
        `path ${patterns(rule).join(' ')}`,
        ...(except.length > 0 ? [`not path ${except.join(' ')}`] : []),
      ]),
      '}',
      `handle ${name} {`,
      ...indent(proxy(ctx, rule.upstream, stripReferer)),
      '}',
    );
  }
  // every other /api/* path is not a route of THIS origin (ADR-10): 404 problem+json, never an upstream request
  body.push(
    'handle /api/* {',
    ...indent([
      'header Content-Type "application/problem+json"',
      'respond `{"type":"about:blank","title":"Not Found","status":404}` 404',
    ]),
    '}',
  );
  // ADR-S-T8-04: the runtime config, on every origin, never cached; a missing file is a 404 (the apps show their transport-failure state),
  // never an SPA fallback to index.html
  body.push(
    `handle ${RUNTIME_CONFIG.path} {`,
    ...indent([
      `root * ${prod?.runtimeConfigRoot ?? opts.runtimeConfigRoot ?? root}`,
      `header Cache-Control ${quote(RUNTIME_CONFIG.cacheControl)}`,
      'file_server {',
      ...indent(['hide .*']),
      '}',
    ]),
    '}',
  );

  if (origin.entry !== undefined) body.push(...entryHandler(profile, countryHeader));

  if (origin.ssr !== undefined) {
    const name = `@ssr_${key}`;
    body.push(
      `${name} {`,
      ...indent([`path ${patterns({ prefix: origin.ssr.prefix }).join(' ')}`]),
      '}',
      `handle ${name} {`,
      ...indent(proxy(ctx, 'ssr', stripReferer)),
      '}',
    );
  }

  const files = (/** @type {string[]} */ extra = []) => [
    `root * ${root}`,
    ...extra,
    'file_server {',
    ...indent(['hide .*']),
    '}',
  ];

  if (origin.shell !== undefined) {
    // the token path is rewritten to the static shell inside the edge: no upstream is ever asked for /p/*, so none can log it (ADR-03)
    body.push(
      `handle ${origin.shell.match} {`,
      ...indent(['rewrite * ' + origin.shell.file, ...files([`header Cache-Control ${quote('no-store')}`])]),
      '}',
      `@shell_assets path ${origin.shell.assets.join(' ')}`,
      'handle @shell_assets {',
      ...indent(files(['encode zstd gzip'])),
      '}',
    );
    body.push('handle {', ...indent(['respond "not found" 404']), '}');
  } else {
    body.push(
      `@immutable path ${origin.immutableAssets.join(' ')}`,
      'handle @immutable {',
      ...indent(files(['header Cache-Control "public, max-age=31536000, immutable"', 'encode zstd gzip'])),
      '}',
      'handle {',
      ...indent(
        files([
          `header Cache-Control ${quote(origin.htmlCache)}`,
          'encode zstd gzip',
          ...(origin.spa ? ['try_files {path} /index.html'] : []),
        ]),
      ),
      '}',
    );
  }

  // an error raised inside a handler (file_server's 404 for a missing file) is answered by the error route, which never saw the headers above
  const errors = [
    '',
    'handle_errors {',
    ...indent([
      'header {',
      ...indent(Object.entries(headers).map(([name, value]) => `${name} ${quote(value)}`)),
      '}',
      'header Content-Type "text/plain; charset=utf-8"',
      'respond "{http.error.status_code} {http.error.status_text}" {http.error.status_code}',
    ]),
    '}',
  ];
  const address =
    prod === undefined
      ? `http://${hostOf(key, profile)}`
      : `https://${hostOfDomain(key, prod.domain)}:${String(LISTEN.https)}`;
  return [
    `${address} {`,
    ...indent([...site, ...(prod === undefined ? body : routed(body)), ...errors]),
    '}',
  ];
}

/**
 * The local profile: plain http on `*.prometheusedu.localhost`, the host-run upstreams, the browser-guard plumbing. Its output is committed (`Caddyfile.local`) and drift-tested.
 * The prod profile: the seven hosts of ADR-S-T8-07 over HTTPS, every input validated (`resolveProdOptions`).
 * @param {{
 *   profile?: import('./matrix.mjs').Profile, blobOrigin?: string, voiceRegion?: string, runtimeConfigRoot?: string,
 *   hashes?: { 'script-src': string[], 'style-src': string[] },
 * } & Partial<import('./prod-options.mjs').ProdInput> & { roots?: Record<import('./matrix.mjs').OriginKey, string> }} [options]
 * @returns {string} the whole Caddyfile
 */
export function renderCaddyfile(options = {}) {
  const profile = options.profile ?? 'local';
  const hashes = options.hashes ?? readInlineHashes();
  if (profile === 'prod') return renderProd(options, hashes);
  /** @type {Ctx} */
  const ctx = {
    profile,
    prod: undefined,
    opts: {
      hashes,
      ...(options.blobOrigin === undefined ? {} : { blobOrigin: options.blobOrigin }),
      ...(options.voiceRegion === undefined ? {} : { voiceRegion: options.voiceRegion }),
      ...(options.runtimeConfigRoot === undefined ? {} : { runtimeConfigRoot: options.runtimeConfigRoot }),
    },
  };
  const out = [
    `# GENERATED by deploy/edge/render-caddyfile.mjs from deploy/edge/matrix.mjs (profile: ${profile}). Do not edit: \`pnpm edge:render\`.`,
    '{',
    ...indent(['admin off', 'auto_https off', 'persist_config off']),
    '}',
    '',
    ...logSnippet(LOCAL_LOG),
    '',
    '# anything that is not one of the four origins: the compose healthcheck answers, every other Host is a 404',
    ':80 {',
    ...indent([
      'handle /__edge/healthz {',
      ...indent(['respond "ok" 200']),
      '}',
      'handle {',
      ...indent(['respond "unknown host" 404']),
      '}',
    ]),
    '}',
  ];
  for (const key of ORIGIN_KEYS) out.push('', ...siteBlock(key, ctx));
  return out.join('\n') + '\n';
}

/** @param {Parameters<typeof renderCaddyfile>[0] & object} options @param {{ 'script-src': string[], 'style-src': string[] }} hashes */
function renderProd(options, hashes) {
  const prod = resolveProdOptions(options);
  /** @type {Ctx} */
  const ctx = {
    profile: 'prod',
    prod,
    opts: {
      hashes,
      blobOrigin: prod.blobOrigin,
      vendors: prod.vendors,
      ...(prod.voiceRegion === undefined ? {} : { voiceRegion: prod.voiceRegion }),
    },
  };
  const out = [
    `# GENERATED by deploy/edge/render-caddyfile.mjs from deploy/edge/matrix.mjs (profile: prod, mode: ${prod.mode}). Do not edit.`,
    ...globalOptions(prod),
    '',
    ...logSnippet(prodLog(prod)),
  ];
  for (const key of ORIGIN_KEYS) out.push('', ...siteBlock(key, ctx));
  out.push('', ...extraHostBlocks(prod));
  return out.join('\n') + '\n';
}
