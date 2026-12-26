// The production hosts that are not browser origins (ADR-S-T8-07): `hooks.` (vendor webhooks only), `blob.` (presigned object access), `www.` (redirect), the HTTP listener that redirects
// the seven names to HTTPS, the catch-alls that answer nothing for any other name, and the loopback health listener.
import { indent, quote } from './caddy-text.mjs';
import {
  EXTRA_HOSTS,
  PRIVATE_PATHS,
  VENDOR_MODE_HEADER,
  WEBHOOK_MAX_BODY_BYTES,
  WEBHOOK_PATHS,
  commonHeaders,
  hostFor,
  servedHosts,
} from './matrix.mjs';
import { LISTEN } from './prod-options.mjs';
import {
  azureBlobProxyLines,
  clientHeaderLines,
  proxyLines,
  routed,
  tlsLines,
} from './render-edge-security.mjs';

/** @typedef {ReturnType<import('./prod-options.mjs').resolveProdOptions>} Prod */

/** The marker header of a rehearsal stack (none in live). @param {Prod} prod @returns {Record<string, string>} */
export const vendorModeHeaders = (prod) =>
  prod.vendorMode === 'rehearsal' ? { [VENDOR_MODE_HEADER.name]: VENDOR_MODE_HEADER.rehearsal } : {};

/** The headers of a host that serves no document: nothing may run in it, and nothing of it may be indexed. @param {Prod} prod */
const apiHeaders = (prod) => ({
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Referrer-Policy': 'no-referrer',
  ...commonHeaders('prod', { hsts: prod.mode !== 'localhost' }),
  'X-Robots-Tag': 'noindex, nofollow',
  ...vendorModeHeaders(prod),
});

const headerBlock = (/** @type {Record<string, string>} */ headers, /** @type {string} */ prefix = '>') => [
  'header {',
  ...indent(Object.entries(headers).map(([name, value]) => `${prefix}${name} ${quote(value)}`)),
  '}',
];

/** An error raised inside a handler is answered by the error route, which never saw the headers above. */
const errorRoute = (/** @type {Record<string, string>} */ headers) => [
  '',
  'handle_errors {',
  ...indent([
    ...headerBlock(headers, ''),
    'header Content-Type "text/plain; charset=utf-8"',
    'respond "{http.error.status_code} {http.error.status_text}" {http.error.status_code}',
  ]),
  '}',
];

const privateHandle = (/** @type {string[]} */ paths = PRIVATE_PATHS) => [
  `@private path ${paths.join(' ')}`,
  'handle @private {',
  ...indent(['respond "not found" 404']),
  '}',
];

const unsafeHandle = () => [
  "@unsafe expression `{http.request.uri}.matches('(?i)^[^?]*(/[.][.]?(/|$|[?])|%2e|%2f|%5c|%00)')`",
  'handle @unsafe {',
  ...indent(['respond "bad request" 400']),
  '}',
];

/** @param {Prod} prod @param {string} host @param {string[]} body */
const httpsSite = (prod, host, body) => [
  `https://${host}:${String(LISTEN.https)} {`,
  ...indent([
    ...tlsLines(prod),
    'import redacted_log',
    '',
    ...headerBlock(apiHeaders(prod)),
    '',
    ...routed(body),
    ...errorRoute(apiHeaders(prod)),
  ]),
  '}',
];

/** `hooks.`: the registered vendor webhooks, POST only, 1 MiB at most, to the core. Everything else is a 404. @param {Prod} prod */
function hooks(prod) {
  const exact = WEBHOOK_PATHS.exact.join(' ');
  const prefix = WEBHOOK_PATHS.prefix.map((p) => `${p}/*`).join(' ');
  return httpsSite(prod, hostFor(EXTRA_HOSTS.hooks, prod.domain), [
    ...clientHeaderLines(prod, { setClientIp: true }),
    'request_body {',
    ...indent([`max_size ${String(WEBHOOK_MAX_BODY_BYTES)}`]),
    '}',
    '',
    ...unsafeHandle(),
    ...privateHandle(),
    '@webhook {',
    ...indent(['method POST', `path ${exact} ${prefix}`]),
    '}',
    'handle @webhook {',
    ...indent(proxyLines(prod, 'core')),
    '}',
    'handle {',
    ...indent(['respond "not found" 404']),
    '}',
  ]);
}

/**
 * `blob.`: the object store's presigned URLs (path style, `/<bucket>/<key>?X-Amz-...`). Reads (GET, HEAD, and the CORS preflight) pass; a PUT passes only into the `quarantine` bucket and is capped at
 * the upload limit (413 above it, A1 M-6); every other method is a 405, and the store's own administrative paths are a 404. An S3 upstream sees the Host the browser signed, port included.
 * An Azure account also has operations behind `?comp=` (blocks, tags, properties) and behind `x-ms-*` request headers (another stored type, a copy from a URL) that a write link would open. None passes: the
 * first are a 400, every one of the second is deleted, so an upload is one whole Put Blob under the cap with the headers the edge sets (ADR-S-T8-17 decision 7).
 * @param {Prod} prod
 */
function blob(prod) {
  const azure = prod.blobStore === 'azure-blob';
  const proxy = (/** @type {boolean} */ put) =>
    azure ? azureBlobProxyLines(prod, { put }) : proxyLines(prod, 'blob', { hostPort: true });
  return httpsSite(prod, hostFor(EXTRA_HOSTS.blob, prod.domain), [
    ...clientHeaderLines(prod, { setClientIp: false }),
    ...(azure ? ['request_header -x-ms-*'] : []),
    '',
    ...unsafeHandle(),
    ...privateHandle([...PRIVATE_PATHS, '/minio/*']),
    ...(azure
      ? ['@operation query comp=*', 'handle @operation {', ...indent(['respond "bad request" 400']), '}']
      : []),
    '@put_quarantine {',
    ...indent(['method PUT', 'path /quarantine/*']),
    '}',
    'handle @put_quarantine {',
    ...indent([
      'request_body {',
      ...indent([`max_size ${String(prod.uploadMaxBytes)}`]),
      '}',
      ...proxy(true),
    ]),
    '}',
    '@read method GET HEAD OPTIONS',
    'handle @read {',
    ...indent(proxy(false)),
    '}',
    'handle {',
    ...indent(['respond "method not allowed" 405']),
    '}',
  ]);
}

/** `www.` is the apex, permanently. @param {Prod} prod */
function www(prod) {
  return httpsSite(prod, hostFor(EXTRA_HOSTS.www, prod.domain), [
    ...clientHeaderLines(prod, { setClientIp: false }),
    ...privateHandle(),
    `redir https://${prod.domain}${prod.publicPortSuffix}{uri} 308`,
  ]);
}

/**
 * @param {Prod} prod
 * @returns {string[]} the three extra HTTPS sites, the HTTP redirect, both catch-alls (no site for any other name) and the loopback health listener
 */
export function extraHostBlocks(prod) {
  const headers = apiHeaders(prod);
  const http = servedHosts(prod.domain).map((host) => `http://${host}:${String(LISTEN.http)}`);
  return [
    ...hooks(prod),
    '',
    ...blob(prod),
    '',
    ...www(prod),
    '',
    '# HTTP: the seven names are sent to HTTPS (on the public port), every other name gets nothing',
    `${http.join(', ')} {`,
    ...indent([
      ...headerBlock(headers),
      `redir https://{http.request.host}${prod.publicPortSuffix}{uri} 308`,
    ]),
    '}',
    '',
    `http://:${String(LISTEN.http)} {`,
    ...indent([...headerBlock(headers), 'respond "not found" 404']),
    '}',
    '',
    '# HTTPS to a name that is not one of the seven: no site, no content',
    `https://:${String(LISTEN.https)} {`,
    ...indent([...tlsLines(prod), ...headerBlock(headers), 'respond "not found" 404']),
    '}',
    '',
    '# the container healthcheck: loopback only, never published',
    `http://127.0.0.1:${String(LISTEN.health)} {`,
    ...indent([
      'bind 127.0.0.1',
      'handle /healthz {',
      ...indent(['respond "ok" 200']),
      '}',
      'handle {',
      ...indent(['respond "not found" 404']),
      '}',
    ]),
    '}',
  ];
}
