// The inputs of the production Caddyfile, validated (ADR-S-T8-07). Every value that is written into the Caddyfile passes one of the shapes below first: a domain, a port, an upstream
// address, a file path, an e-mail address or a CIDR can never carry a newline, a brace, a quote or a placeholder into the rendered file, so no configured value can add a directive.
import { DOMAIN_SHAPE } from './shapes.mjs';
import { EdgeConfigError } from './errors.mjs';
import { ALL_VENDORS, VOICE_CONNECT } from './matrix.mjs';
import { parseCidr } from './trust.mjs';

/** The ports Caddy listens on INSIDE the container (the image runs as a non-root user: no port below 1024). The published ports are the compose file's business. */
export const LISTEN = Object.freeze({ https: 8443, http: 8080, health: 2020 });

const MODES = /** @type {const} */ (['localhost', 'acme', 'cloudflare']);
const UPSTREAM = /^https:\/\/([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?):(\d{1,5})$/;
const FILE_PATH = /^\/[A-Za-z0-9._/-]{1,200}$/;
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,200}\.[A-Za-z]{2,24}$/;
const HEADER_NAME = /^x-prom-[a-z]+(?:-[a-z]+)*$/;

/** @param {unknown} value @param {string} name @returns {string} */
function filePath(value, name) {
  if (typeof value !== 'string' || !FILE_PATH.test(value) || value.includes('..') || value.includes('//'))
    throw new EdgeConfigError('EDGE_PATH_INVALID', `${name}: must be a plain absolute path`);
  return value;
}

/** @param {unknown} value @param {string} name @returns {{ host: string, port: number, url: string }} */
function upstream(value, name) {
  const m = typeof value === 'string' ? UPSTREAM.exec(value) : null;
  const port = m === null ? 0 : Number(m[2]);
  if (m === null || port < 1 || port > 65535)
    throw new EdgeConfigError(
      'EDGE_UPSTREAM_INVALID',
      `${name}: must be https://<host>:<port> (TLS to every upstream, verified against the stack CA)`,
    );
  return { host: m[1] ?? '', port, url: `https://${m[1] ?? ''}:${String(port)}` };
}

/**
 * @typedef {{
 *   domain: string, mode: 'localhost' | 'acme' | 'cloudflare', publicPort: number,
 *   headers: { clientIp: string, country: string },
 *   upstreamCa: string, upstreams: { core: string, 'ops-api': string, ssr: string, blob: string },
 *   tls: { cert: string, key: string } | undefined, acmeEmail: string | undefined,
 *   trustedProxies: readonly string[], vendors: import('./matrix.mjs').Vendors, vendorMode: 'live' | 'rehearsal',
 *   voiceRegion: 'GLOBAL' | 'EU' | undefined, runtimeConfigRoot: string, uploadMaxBytes: number, blobStore: 's3' | 'azure-blob',
 *   roots: Record<'public' | 'pay' | 'app' | 'ops', string>,
 * }} ProdInput
 */

/**
 * @param {Partial<ProdInput>} input
 * @returns {{
 *   domain: string, mode: 'localhost' | 'acme' | 'cloudflare', publicPort: number, publicPortSuffix: string,
 *   headers: { clientIp: string, country: string }, upstreams: Record<'core' | 'ops-api' | 'ssr' | 'blob', { host: string, port: number, url: string }>,
 *   tls: { cert: string, key: string } | undefined, acmeEmail: string | undefined, upstreamCa: string, trustedProxies: readonly string[],
 *   vendors: import('./matrix.mjs').Vendors, vendorMode: 'live' | 'rehearsal', voiceRegion: 'GLOBAL' | 'EU' | undefined,
 *   runtimeConfigRoot: string, uploadMaxBytes: number, blobStore: 's3' | 'azure-blob', blobOrigin: string, roots: Record<'public' | 'pay' | 'app' | 'ops', string>,
 * }}
 */
export function resolveProdOptions(input) {
  const domain = input.domain;
  if (typeof domain !== 'string' || !DOMAIN_SHAPE.test(domain))
    throw new EdgeConfigError(
      'EDGE_DOMAIN_INVALID',
      'domain: must be a lower-case registrable domain with at least two labels',
    );
  const mode = input.mode;
  if (mode === undefined || !MODES.includes(mode))
    throw new EdgeConfigError('EDGE_MODE_INVALID', "mode: must be 'localhost', 'acme' or 'cloudflare'");
  const publicPort = input.publicPort ?? 443;
  if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535)
    throw new EdgeConfigError('EDGE_PORT_INVALID', 'publicPort: must be an integer from 1 to 65535');
  const headers = input.headers;
  if (headers === undefined || !HEADER_NAME.test(headers.clientIp) || !HEADER_NAME.test(headers.country))
    throw new EdgeConfigError(
      'EDGE_HEADER_INVALID',
      'headers: the client-ip and country header names (x-prom-*) are required',
    );
  const given = input.upstreams;
  if (given === undefined)
    throw new EdgeConfigError('EDGE_UPSTREAM_INVALID', 'upstreams: core, ops-api, ssr and blob are required');
  const upstreams = {
    core: upstream(given.core, 'upstreams.core'),
    'ops-api': upstream(given['ops-api'], 'upstreams.ops-api'),
    ssr: upstream(given.ssr, 'upstreams.ssr'),
    blob: upstream(given.blob, 'upstreams.blob'),
  };
  let tls;
  let acmeEmail;
  if (mode === 'acme') {
    if (input.tls !== undefined)
      throw new EdgeConfigError(
        'EDGE_TLS_INPUT_INVALID',
        'tls: EDGE_MODE=acme obtains its own certificates; a static certificate is not an input',
      );
    if (typeof input.acmeEmail !== 'string' || !EMAIL.test(input.acmeEmail))
      throw new EdgeConfigError(
        'EDGE_TLS_INPUT_INVALID',
        'acmeEmail: a valid address is required for EDGE_MODE=acme',
      );
    acmeEmail = input.acmeEmail;
  } else {
    if (input.acmeEmail !== undefined)
      throw new EdgeConfigError('EDGE_TLS_INPUT_INVALID', `acmeEmail: not an input of EDGE_MODE=${mode}`);
    if (input.tls === undefined)
      throw new EdgeConfigError(
        'EDGE_TLS_INPUT_INVALID',
        `tls: the certificate and key paths are required for EDGE_MODE=${mode}`,
      );
    tls = { cert: filePath(input.tls.cert, 'tls.cert'), key: filePath(input.tls.key, 'tls.key') };
  }
  const trustedProxies = (input.trustedProxies ?? []).map(parseCidr);
  if (mode !== 'cloudflare' && trustedProxies.length > 0)
    throw new EdgeConfigError(
      'EDGE_TRUSTED_PROXY_MODE',
      `trustedProxies: only EDGE_MODE=cloudflare trusts a proxy (mode ${mode})`,
    );
  if (mode === 'cloudflare' && trustedProxies.length === 0)
    throw new EdgeConfigError(
      'EDGE_TRUSTED_PROXY_INVALID',
      'trustedProxies: EDGE_MODE=cloudflare needs at least one range',
    );
  const vendorMode = input.vendorMode;
  if (vendorMode !== 'live' && vendorMode !== 'rehearsal')
    throw new EdgeConfigError('EDGE_OPTION_INVALID', "vendorMode: must be 'live' or 'rehearsal'");
  const vendors = { ...ALL_VENDORS, ...(input.vendors ?? {}) };
  const voiceRegion = input.voiceRegion;
  if (vendors.voice && (voiceRegion === undefined || !Object.hasOwn(VOICE_CONNECT, voiceRegion)))
    throw new EdgeConfigError(
      'EDGE_OPTION_INVALID',
      'voiceRegion: GLOBAL or EU is required while the voice agent is on',
    );
  if (!vendors.voice && voiceRegion !== undefined)
    throw new EdgeConfigError('EDGE_OPTION_INVALID', 'voiceRegion: set while the voice agent is off');
  const uploadMaxBytes = input.uploadMaxBytes;
  if (typeof uploadMaxBytes !== 'number' || !Number.isInteger(uploadMaxBytes) || uploadMaxBytes < 1)
    throw new EdgeConfigError(
      'EDGE_OPTION_INVALID',
      'uploadMaxBytes: the upload cap of the blob host is required',
    );
  const blobStore = input.blobStore;
  if (blobStore !== 's3' && blobStore !== 'azure-blob')
    throw new EdgeConfigError('EDGE_OPTION_INVALID', "blobStore: must be 's3' or 'azure-blob'");
  const publicPortSuffix = publicPort === 443 ? '' : `:${String(publicPort)}`;
  return {
    domain,
    mode,
    publicPort,
    publicPortSuffix,
    headers,
    upstreams,
    tls,
    acmeEmail,
    upstreamCa: filePath(input.upstreamCa, 'upstreamCa'),
    trustedProxies,
    vendors,
    vendorMode,
    voiceRegion,
    runtimeConfigRoot: filePath(input.runtimeConfigRoot, 'runtimeConfigRoot'),
    roots: {
      public: filePath(input.roots?.public, 'roots.public'),
      pay: filePath(input.roots?.public, 'roots.public'),
      app: filePath(input.roots?.app, 'roots.app'),
      ops: filePath(input.roots?.ops, 'roots.ops'),
    },
    uploadMaxBytes,
    blobStore,
    blobOrigin: `https://blob.${domain}${publicPortSuffix}`,
  };
}
