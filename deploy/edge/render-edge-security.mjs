// The production edge's trust and transport directives (ADR-S-T8-07): the global options, the TLS of every site, what is believed about the client, and the verified TLS to every upstream.
import { indent } from './caddy-text.mjs';
import {
  CF_CLIENT_IP_HEADER,
  CF_COUNTRY_HEADER,
  COUNTRY_VALUE,
  STRIPPED_REQUEST_HEADERS,
} from './matrix.mjs';
import { LISTEN } from './prod-options.mjs';

/** @typedef {ReturnType<import('./prod-options.mjs').resolveProdOptions>} Prod */

/** @param {Prod} prod @returns {string[]} the global options block */
export function globalOptions(prod) {
  const servers = [
    'servers {',
    ...indent([
      // HTTP/3 is never offered: its UDP port is not published, and an `Alt-Svc: h3=":8443"` would send browsers to the container's port instead of the public one
      'protocols h1 h2',
      ...(prod.trustedProxies.length > 0
        ? [
            `trusted_proxies static ${prod.trustedProxies.join(' ')}`,
            // with several hops in a header, the right-most address that is not itself trusted is the client
            'trusted_proxies_strict',
            `client_ip_headers ${CF_CLIENT_IP_HEADER}`,
          ]
        : []),
    ]),
    '}',
  ];
  return [
    '{',
    ...indent([
      // no admin endpoint at all: the configuration is the file, and nothing can reload or inspect it over a socket
      'admin off',
      prod.mode === 'acme' ? 'auto_https disable_redirects' : 'auto_https off',
      'persist_config off',
      `http_port ${String(LISTEN.http)}`,
      `https_port ${String(LISTEN.https)}`,
      'grace_period 10s',
      ...(prod.acmeEmail === undefined ? [] : [`email ${prod.acmeEmail}`]),
      ...servers,
    ]),
    '}',
  ];
}

/** @param {Prod} prod @returns {string[]} the `tls` line of one HTTPS site (none for ACME: the certificate is the site's own, obtained by Caddy) */
export const tlsLines = (prod) => (prod.tls === undefined ? [] : [`tls ${prod.tls.cert} ${prod.tls.key}`]);

/**
 * R1 HIGH-1 and R1 cycle 2 MEDIUM 3: `Connection` is a client-controlled list of headers that the reverse proxy removes from the request it sends on (RFC 9110 7.6.1), AFTER the edge wrote its own. A client that
 * sends `Connection: X-Prom-Client-Ip` therefore erased the address the edge had just written. And `Upgrade` asks the proxy to tunnel: an upstream that answered 101 would carry the client past every path rule of
 * the edge. No upstream of ours (core, ops-api, web-ssr, MinIO) takes an upgrade, so neither header may reach the proxy: both are deleted from every request, before anything the edge writes. The keep-alive
 * between the edge and its upstreams is the transport's own and does not depend on the client's `Connection`.
 * @returns {string[]}
 */
export const connectionLines = () => ['request_header -Connection', 'request_header -Upgrade'];

/**
 * What a request may say about itself, and what the edge says instead. In this order, on every request of every host:
 *  0. `Connection` and `Upgrade` are deleted (`connectionLines`), so that no later header can be named away;
 *  1. every header a client could use to pose as the edge, a proxy or a test is deleted (`x-prom-*`, `x-forwarded-*`, `cf-*`, the test-hook prefix, `forwarded`, ...);
 *  2. `cloudflare` mode only: the country Cloudflare sent is copied to `x-prom-country` IF the socket peer is in the trusted ranges AND it is a country (an ISO pair or Tor's `T1`; `XX`
 *     "unknown" and anything malformed is no header at all);
 *  3. `x-prom-client-ip` is the client address Caddy derives: the socket peer, or `CF-Connecting-IP` when the peer is trusted;
 *  4. the `cf-*` headers are deleted last, so no upstream ever sees one.
 * Written order matters: emit inside `routed(...)` only.
 * @param {Prod} prod @param {{ setClientIp: boolean }} options
 */
export function clientHeaderLines(prod, { setClientIp }) {
  const deleted = (/** @type {string} */ name) => `request_header -${name}`;
  const cf = STRIPPED_REQUEST_HEADERS.filter((h) => h.startsWith('CF-'));
  const other = STRIPPED_REQUEST_HEADERS.filter((h) => !h.startsWith('CF-'));
  const country =
    prod.mode === 'cloudflare'
      ? [
          '@cf_country {',
          ...indent([
            `remote_ip ${prod.trustedProxies.join(' ')}`,
            `header_regexp cf_country ${CF_COUNTRY_HEADER} ${COUNTRY_VALUE}`,
            `not header ${CF_COUNTRY_HEADER} XX`,
          ]),
          '}',
          `request_header @cf_country ${prod.headers.country} "{http.request.header.${CF_COUNTRY_HEADER}}"`,
        ]
      : [];
  // The caller emits these lines inside the `route` that holds the whole body of the site (`routed`): Caddy sorts separate directives of a site (matched `request_header`s and `handle`s are not run in file order),
  // and the country must be copied BEFORE the cf-* are deleted, after the x-prom-* are. Only a `route` keeps the written order.
  return [
    ...connectionLines(),
    ...other.map(deleted),
    ...country,
    ...(setClientIp ? [`request_header ${prod.headers.clientIp} "{client_ip}"`] : []),
    ...cf.map(deleted),
  ];
}

/**
 * The body of a production site as ONE `route`: the client-header scrub first, then every handler, in the order written (see `clientHeaderLines`). `tls`, `log`, the response `header` block and
 * `handle_errors` are site-level directives and stay outside it.
 * @param {string[]} lines @returns {string[]}
 */
export const routed = (lines) => ['route {', ...indent(lines), '}'];

/**
 * The blob host's upstream when the vault is an Azure blob account (ADR-S-T8-09). Unlike an S3 signature, a SAS does not cover the host, and the service answers only to its own name with a certificate of a
 * public CA: so the upstream gets its own Host and is verified against the system roots. `x-ms-blob-type` is the one header Put Blob demands beyond what a presigned PUT carries;
 * the site deletes whatever the client sent under that prefix first. `t8-put-link-headers.test.ts` holds it equal to what the Azure adapter puts beside a link.
 * @param {Prod} prod @param {{ put?: boolean }} options
 */
export function azureBlobProxyLines(prod, { put = false } = {}) {
  const target = prod.upstreams.blob;
  return [
    `reverse_proxy ${target.url} {`,
    ...indent([
      `header_up Host ${target.host}`,
      ...(put ? ['header_up x-ms-blob-type BlockBlob'] : []),
      'transport http {',
      ...indent(['tls', 'dial_timeout 5s']),
      '}',
    ]),
    '}',
  ];
}

/**
 * `reverse_proxy` to one upstream over TLS, verified against the stack CA (the server name defaults to the upstream's host, which the certificate must carry). A certificate the stack CA did
 * not issue, or issued for another name, is a handshake failure and therefore a 502; there is no `insecure_skip_verify` anywhere.
 * @param {Prod} prod @param {'core' | 'ops-api' | 'ssr' | 'blob'} name @param {{ stripReferer?: boolean, hostPort?: boolean }} options
 */
export function proxyLines(prod, name, { stripReferer = false, hostPort = false } = {}) {
  const target = prod.upstreams[name];
  return [
    `reverse_proxy ${target.url} {`,
    ...indent([
      // MED-1: a Referer that reaches the edge anyway stops here
      ...(stripReferer ? ['header_up -Referer'] : []),
      // the S3 signature covers the Host the browser used, port included (A1 M-6)
      ...(hostPort ? ['header_up Host {http.request.hostport}'] : []),
      'transport http {',
      ...indent([`tls_trust_pool file ${prod.upstreamCa}`, 'dial_timeout 5s']),
      '}',
    ]),
    '}',
  ];
}
