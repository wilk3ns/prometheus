// ENG-T7 M-D1 fitness: the edge matrix (deploy/edge/matrix.mjs), its rendering and the compose wiring, without Docker. The behaviour behind a real
// Caddy is proved by `pnpm e2e:edge`; these controls keep the generated file honest and the invariants greppable.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  LOG_REDACT,
  MATRIX,
  ORIGIN_KEYS,
  VOICE_CONNECT,
  cspFor,
  permissionsPolicyFor,
  readInlineHashes,
  LOCAL_BLOB_ORIGIN,
  ENTRY,
  entryLocale,
} from '../../../deploy/edge/matrix.mjs';
import { renderCaddyfile } from '../../../deploy/edge/render-caddyfile.mjs';
import { DEFAULT_TRUSTED_PROXIES } from '../../../deploy/edge/trust.mjs';

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const siteBlocks = (caddyfile: string): Map<string, string> => {
  const blocks = new Map<string, string>();
  for (const m of caddyfile.matchAll(/^(https?:\/\/[^\s{]+) \{\n([\s\S]*?)^\}/gm))
    blocks.set(m[1] ?? '', m[2] ?? '');
  return blocks;
};
/** A complete production input (T8 P5b-3): the `localhost` mode of a rehearsal-less stack, every vendor on. The detailed rules of the production render are in apps/edge/test/render-prod.test.ts. */
const prodRender = (over: Record<string, unknown> = {}): string =>
  renderCaddyfile({
    profile: 'prod',
    domain: 'prometheusedu.eu',
    mode: 'cloudflare',
    headers: { clientIp: 'x-prom-client-ip', country: 'x-prom-country' },
    upstreams: {
      core: 'https://core:8787',
      'ops-api': 'https://ops-api:8788',
      ssr: 'https://web-ssr:7111',
      blob: 'https://minio:9000',
    },
    tls: {
      cert: '/run/prometheus/secrets/edge_tls_cert.pem',
      key: '/run/prometheus/secrets/edge_tls_key.pem',
    },
    upstreamCa: '/run/prometheus/pki/stack-ca.pem',
    trustedProxies: DEFAULT_TRUSTED_PROXIES,
    vendorMode: 'live',
    voiceRegion: 'GLOBAL',
    runtimeConfigRoot: '/run/edge/config',
    uploadMaxBytes: 15_728_640,
    blobStore: 's3',
    roots: {
      public: '/run/edge/public',
      pay: '/run/edge/public',
      app: '/srv/dist/app',
      ops: '/srv/dist/ops',
    },
    ...over,
  });
const FAKE = { 'script-src': ["'sha256-AAAA'"], 'style-src': ["'sha256-BBBB'"] };

describe('the committed local Caddyfile', () => {
  it('is exactly what the matrix renders (run `pnpm edge:render` after editing matrix.mjs)', () => {
    expect(read('deploy/edge/Caddyfile.local')).toBe(renderCaddyfile({ profile: 'local' }));
  });

  it('has one site per origin on plain http and never allows unsafe-inline / unsafe-eval', () => {
    const file = renderCaddyfile({ profile: 'local' });
    expect([...siteBlocks(file).keys()]).toEqual([
      'http://prometheusedu.localhost',
      'http://pay.prometheusedu.localhost',
      'http://app.prometheusedu.localhost',
      'http://ops.prometheusedu.localhost',
    ]);
    expect(file).not.toMatch(/unsafe-(inline|eval)/);
    expect(file).not.toMatch(/Access-Control/i);
  });
});

describe('CSP matrix (ADR-S-T7-09)', () => {
  it('apex and pay. carry exactly the pinned Astro inline hashes (inline-hashes.json), app. and ops. carry none', () => {
    const pinned = readInlineHashes();
    for (const origin of ORIGIN_KEYS) {
      const csp = cspFor(origin, 'local');
      const hashed = origin === 'public' || origin === 'pay';
      for (const hash of [...pinned['script-src'], ...pinned['style-src']])
        expect(csp.includes(hash), `${origin} ${hash}`).toBe(hashed);
    }
  });

  it('a changed pinned hash changes the policy of exactly the hashed origins (the header can never drift from the build gate)', () => {
    expect(cspFor('public', 'local', { hashes: FAKE })).toContain(
      "script-src 'self' 'sha256-AAAA'; style-src 'self' 'sha256-BBBB'",
    );
    expect(cspFor('pay', 'local', { hashes: FAKE })).toContain("'sha256-AAAA'");
    expect(cspFor('app', 'local', { hashes: FAKE })).not.toContain('sha256');
  });

  it('local profile: no vendor origin, no wildcard, no scheme source, self-only connect/frame-ancestors none', () => {
    for (const origin of ORIGIN_KEYS) {
      // the one local exception is the app. origin's MinIO upload host (T7 M-Q C, pinned in upload-origin.test.ts)
      const csp = cspFor(origin, 'local').replace(
        `connect-src 'self' ${LOCAL_BLOB_ORIGIN}`,
        "connect-src 'self'",
      );
      expect(csp, origin).not.toMatch(/https?:|wss?:|\*|data:|blob:/);
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).not.toContain('upgrade-insecure-requests');
    }
  });

  it('MED-3: the prod profile delegates `payment` to the Stripe frame on pay. and app. only; the local profile and every other origin stay strict', () => {
    for (const origin of ['pay', 'app'] as const) {
      expect(permissionsPolicyFor(origin, 'prod'), origin).toContain(
        'payment=(self "https://js.stripe.com")',
      );
      expect(permissionsPolicyFor(origin, 'local'), origin).toContain('payment=(self)');
      expect(permissionsPolicyFor(origin, 'local'), origin).not.toContain('stripe');
    }
    for (const origin of ['public', 'ops'] as const) {
      expect(permissionsPolicyFor(origin, 'prod'), origin).toContain('payment=()');
      expect(permissionsPolicyFor(origin, 'prod'), origin).not.toContain('stripe');
    }
    const prod = prodRender();
    expect(prod).toContain('payment=(self \\"https://js.stripe.com\\")');
    expect(renderCaddyfile({ profile: 'local' })).not.toContain('js.stripe.com');
  });

  it('MED-1: the log redaction drops the WHOLE /p/ and unsubscribe URI, query included', () => {
    const re = new RegExp(LOG_REDACT.pattern);
    for (const uri of [
      '/p/TOKEN?payment_intent_client_secret=pi_x_secret_y&redirect_status=succeeded',
      '/p/TOKEN',
      '/api/v1/public/unsubscribe/TOKEN?x=1',
    ])
      expect(uri.replace(re, LOG_REDACT.replacement), uri).toMatch(
        /^(\/p\/|\/api\/v1\/public\/unsubscribe\/)\[REDACTED\]$/,
      );
  });

  it('[H-2] the log redaction drops the whole QUERY STRING of a back-office URI and leaves a path without a query as it is', () => {
    const re = new RegExp(LOG_REDACT.pattern);
    expect(
      '/api/v1/admin/applicants?q=ada%40example.com&status=ACTIVE'.replace(re, LOG_REDACT.replacement),
    ).toBe('/api/v1/admin/applicants?[REDACTED]');
    expect('/api/v1/admin/orders?ref=PRM-1'.replace(re, LOG_REDACT.replacement)).toBe(
      '/api/v1/admin/orders?[REDACTED]',
    );
    // controls: a query-less admin path and a public path are not touched
    expect('/api/v1/admin/me'.replace(re, LOG_REDACT.replacement)).toBe('/api/v1/admin/me');
    expect('/api/v1/applications?x=1'.replace(re, LOG_REDACT.replacement)).toBe('/api/v1/applications?x=1');
    // the renderer writes the same pattern into every site's log filter
    expect(renderCaddyfile({ profile: 'local' })).toContain('(?:/api/v1/admin/');
  });

  it('[ADR-S-T7-24] the app. CSP carries exactly ONE residency set, and no jsdelivr / cdn. origin in either profile or region', () => {
    const base = { blobOrigin: 'https://blob.example.eu' };
    const global = cspFor('app', 'prod', { ...base, voiceRegion: 'GLOBAL' });
    const eu = cspFor('app', 'prod', { ...base, voiceRegion: 'EU' });
    for (const host of VOICE_CONNECT.GLOBAL) expect(global, host).toContain(host);
    for (const host of VOICE_CONNECT.EU) expect(eu, host).toContain(host);
    // exactly one set: the EU policy names no global host and the global policy no residency host
    expect(eu).not.toMatch(/livekit\.rtc\.elevenlabs\.io|\/\/api\.elevenlabs\.io/);
    expect(global).not.toContain('residency');
    for (const [name, csp] of [
      ['prod GLOBAL', global],
      ['prod EU', eu],
      ['local', cspFor('app', 'local')],
    ] as const) {
      expect(csp, name).not.toMatch(/jsdelivr|cdn\./i);
    }
  });

  it('prod profile: vendor origins appear only where ADR-09 names them; ops. has none', () => {
    const opts = { blobOrigin: 'https://blob.example.eu', voiceRegion: 'GLOBAL' };
    expect(cspFor('pay', 'prod', opts)).toContain('https://js.stripe.com');
    expect(cspFor('pay', 'prod', opts)).not.toContain('turnstile');
    const app = cspFor('app', 'prod', opts);
    for (const vendor of [
      'https://js.stripe.com',
      'https://challenges.cloudflare.com',
      'https://api.elevenlabs.io',
      'wss://livekit.rtc.elevenlabs.io',
      'accounts.google.com',
      'appleid',
      'https://blob.example.eu',
    ])
      expect(app, vendor).toContain(vendor);
    expect(cspFor('ops', 'prod', opts)).toBe(cspFor('ops', 'local').concat('; upgrade-insecure-requests'));
    expect(cspFor('public', 'prod', opts)).not.toMatch(/https?:/);
    expect(() => cspFor('app', 'prod')).toThrow(/blobOrigin/);
    expect(() => cspFor('app', 'prod', { blobOrigin: opts.blobOrigin })).toThrow(/voiceRegion/);
    expect(() => cspFor('app', 'prod', { ...opts, voiceRegion: 'US' })).toThrow(/voiceRegion/);
  });
});

describe('rendered sites: isolation of the four origins (ADR-S-T7-10, -03)', () => {
  const blocks = siteBlocks(renderCaddyfile({ profile: 'local' }));
  const site = (sub: string): string => blocks.get(`http://${sub}prometheusedu.localhost`) ?? '';

  it('/api/v1/admin is routed on ops. alone, and only to the ops-api upstream', () => {
    expect(site('ops.')).toContain('/api/v1/admin/*');
    for (const sub of ['', 'pay.', 'app.'])
      expect(site(sub), sub).not.toMatch(/\/api\/v1\/admin(?!\/)|\/api\/v1\/admin\/\*/);
    const opsApiHandle = /@api_ops_0 \{[\s\S]*?\}\n\thandle @api_ops_0 \{\n\t\t(reverse_proxy [^\n]+)/.exec(
      site('ops.'),
    );
    expect(opsApiHandle?.[1]).toContain('OPS_UPSTREAM_PORT');
    for (const sub of ['', 'pay.', 'app.']) expect(site(sub)).not.toContain('OPS_UPSTREAM_PORT');
  });

  it('every origin refuses every other /api/* path itself', () => {
    for (const [name, block] of blocks) expect(block, name).toContain('handle /api/* {');
  });

  it('/p/* is rewritten to the static shell on pay. only; the apex and the SPAs have no such route', () => {
    expect(site('pay.')).toMatch(/handle \/p\/\* \{\n\t\trewrite \* \/pay\/index\.html/);
    for (const sub of ['', 'app.', 'ops.']) expect(site(sub), sub).not.toContain('/p/*');
    expect(MATRIX.pay.shell?.match).toBe('/p/*');
  });

  it('the Referer is stripped before the upstream on the origins whose policy is no-referrer', () => {
    expect(site('pay.')).toContain('header_up -Referer');
    expect(site('ops.')).toContain('header_up -Referer');
    expect(site('app.')).not.toContain('header_up -Referer');
  });

  it('the path-normalisation guard and the error route (headers on file_server 404s) exist on every site', () => {
    for (const [name, block] of blocks) {
      expect(block, name).toContain('handle @unsafe {');
      expect(block, name).toContain('handle_errors {');
    }
  });

  it('every access log is redacted before it is written', () => {
    const file = renderCaddyfile({ profile: 'local' });
    expect(file).toContain(
      'request>uri regexp "^((?:/p/|/api/v1/public/unsubscribe/)|(?:/api/v1/admin/[^?]*[?])).*" "$1[REDACTED]"',
    );
    for (const field of [
      'request>headers>Referer',
      'request>headers>Cookie',
      'request>headers>Authorization',
      'resp_headers>Set-Cookie',
    ])
      expect(file).toContain(`${field} delete`);
    for (const [name, block] of blocks) expect(block, name).toContain('import redacted_log');
  });

  it('browser-guard plumbing and the :80 catch-all are local-only; the prod render serves the seven hosts of ADR-S-T8-07 and nothing else', () => {
    const prod = prodRender();
    expect(prod).not.toContain('/__guard');
    expect(prod).not.toContain(':80 {');
    expect(prod).toContain('Strict-Transport-Security');
    expect([...siteBlocks(prod).keys()]).toEqual([
      'https://prometheusedu.eu:8443',
      'https://pay.prometheusedu.eu:8443',
      'https://app.prometheusedu.eu:8443',
      'https://ops.prometheusedu.eu:8443',
      'https://hooks.prometheusedu.eu:8443',
      'https://blob.prometheusedu.eu:8443',
      'https://www.prometheusedu.eu:8443',
      'http://:8080',
      'https://:8443',
      'http://127.0.0.1:2020',
    ]);
    expect(renderCaddyfile({ profile: 'local' })).toContain('/__guard/storage-probe');
  });
});

describe('compose wiring (ADR-S-T7-15)', () => {
  const compose = read('deploy/compose/compose.yaml').replaceAll('\r\n', '\n');
  const edge = /^ {2}edge:\n([\s\S]*?)(?=^\S|^ {2}[a-z-]+:\n)/m.exec(compose)?.[1] ?? '';

  it('the edge image is pinned by digest and the service is opt-in (profile edge)', () => {
    expect(edge).toMatch(/image: caddy@sha256:[0-9a-f]{64}/);
    expect(edge).toContain('profiles: [edge]');
  });

  it('binds loopback only, mounts every dist/ read-only and refuses to create a missing host path', () => {
    expect(edge).toContain("'127.0.0.1:${EDGE_PORT:-7080}:80'");
    expect(edge.match(/read_only: true\n\s+bind: \{ create_host_path: false \}/g)).toHaveLength(3);
    expect(edge).toContain('/etc/caddy/Caddyfile:ro');
    expect(edge).toMatch(/\n {4}read_only: true/);
    expect(edge).toContain('cap_drop: [ALL]');
    expect(edge).toContain('host.docker.internal:host-gateway');
  });

  it('[R1 C2 vanta] each of the three dist/ mounts is overridable (a local-adapter build must not overwrite the prod dist) and defaults to the prod tree', () => {
    for (const [variable, fallback] of [
      ['EDGE_WEB_PUBLIC_DIST', '../../apps/web-public/dist/client'],
      ['EDGE_WEB_APP_DIST', '../../apps/web-app/dist'],
      ['EDGE_WEB_OPS_DIST', '../../apps/web-ops/dist'],
    ] as const)
      expect(edge).toContain('source: ${' + variable + ':-' + fallback + '}');
    // CONTROL: no mount is a bare path any more
    expect(edge).not.toMatch(/source: \.\.\/\.\.\/apps/);
  });

  it('no other service is started by the default `stack:up` because of the edge (it has no depends_on and sits in a profile)', () => {
    expect(edge).not.toContain('depends_on');
  });
});

describe('localized entry (ADR-S-T7-22)', () => {
  const prod = () => prodRender();
  const handler = (file: string): string =>
    file.slice(file.indexOf('@entry path /'), file.indexOf('@entry path /') + 2600);

  it('the reference decision follows the ruled precedence', () => {
    const rows: Array<[string | null, string | null, string]> = [
      ['AZ', 'ru', 'az'],
      ['az', 'en', 'az'],
      [null, null, 'az'],
      ['US', '', 'az'],
      ['DE', 'en-US,en;q=0.9,ru;q=0.8', 'en'],
      ['DE', 'de, ru;q=0.8', 'ru'],
      ['KZ', 'kk', 'ru'],
      ['KZ', 'en', 'en'],
      ['GE', 'ka', 'en'],
      ['UA', 'uk', 'en'],
      ['DE', 'de', 'en'],
      [null, '*', 'en'],
      // R1 NIT: q=0 is "not acceptable" (RFC 9110), so the tag is skipped; a positive weight still counts (controls)
      ['DE', 'ru;q=0', 'en'],
      ['DE', 'ru;q=0.0, en', 'en'],
      ['DE', 'az;q=0, ru', 'ru'],
      ['DE', 'ru;q=0.000, az;q=0.001', 'az'],
      ['DE', 'ru;q=0.5', 'ru'],
      ['DE', 'ru;q=1.0', 'ru'],
      ['KZ', 'ru;q=0', 'ru'], // no acceptable tag: the country rule still applies
      ['DE', 'en;q=0, ru;q=0', 'en'],
    ];
    for (const [country, acceptLanguage, want] of rows)
      expect(entryLocale({ country, acceptLanguage }), `${String(country)} / ${String(acceptLanguage)}`).toBe(
        want,
      );
    expect(ENTRY.ruCountries).toEqual(['RU', 'BY', 'KZ', 'KG', 'TJ', 'TM', 'UZ', 'AM', 'MD']);
  });

  it('the rendered Accept-Language matchers ARE the reference decision (RE2 pattern evaluated here), q=0 and malformed weights included', () => {
    const file = renderCaddyfile({ profile: 'local' });
    const matcher = (locale: string): RegExp => {
      const line = file.split('\n').find((l) => l.includes(`@entry_language_${locale} header_regexp`));
      const source = /Accept-Language \(\?i\)(.*)$/.exec(line ?? '')?.[1];
      if (source === undefined) throw new Error(`no matcher for ${locale}`);
      return new RegExp(source, 'i');
    };
    const [az, ru, en] = [matcher('az'), matcher('ru'), matcher('en')];
    const viaCaddy = (header: string): string => {
      if (header.trim() === '') return 'az';
      return az.test(header) ? 'az' : ru.test(header) ? 'ru' : en.test(header) ? 'en' : 'rest';
    };
    const grid = [
      'az',
      'ru',
      'en',
      'ru;q=0',
      'ru;q=0.0',
      'ru;q=0.000',
      'ru;q=0.0001',
      'ru;q=0.001',
      'ru;q=0.5',
      'ru;q=1',
      'ru;q=1.0',
      'en;q=0, ru;q=0',
      'az;q=0, ru',
      'az;q=0, ru;q=0, en',
      'de, ru;q=0, en;q=0.3',
      'ru ; q = 0',
      'ru;q=abc, en',
      '*;q=0, en',
      'en-US,en;q=0.9,ru;q=0.8',
      'tr-TR,tr;q=0.9',
      'es-419, ru',
    ];
    for (const header of grid) {
      const reference = entryLocale({ country: 'DE', acceptLanguage: header });
      const rendered = viaCaddy(header);
      // `rest` is the country / fallback branch: in the reference that is en for DE
      expect(rendered === 'rest' ? 'en' : rendered, header).toBe(reference);
    }
    // CONTROL: the old matcher shape (any parameters) would have chosen ru for `ru;q=0`
    const oldRu =
      /^(?:\s*(?:\*|[a-z]|[a-z]{3,8}|[b-df-qs-z][a-z]|a[a-y]|e[a-mo-z]|r[a-tv-z])(?:-[a-z0-9]{1,8})*\s*(?:;[^,]*)?,)*\s*ru(?:-[a-z0-9]{1,8})*\s*(?:;[^,]*)?(?:,|$)/i;
    expect(oldRu.test('ru;q=0')).toBe(true);
    expect(ru.test('ru;q=0')).toBe(false);
  });

  it('the local render reads X-Edge-Country, redirects only the apex, and puts no-store, Vary and noindex inside a route; CONTROL: without the route the assertion fails', () => {
    const local = renderCaddyfile({ profile: 'local' });
    const entry = handler(local);
    expect(entry).toContain('handle @entry {\n\t\troute {');
    expect(entry).toContain('header >Cache-Control "no-store"');
    expect(entry).toContain('X-Edge-Country');
    expect(local.match(/@entry path/g)).toHaveLength(1); // the apex only
    const withoutRoute = entry.replace('route {', '');
    expect(withoutRoute.includes('handle @entry {\n\t\troute {')).toBe(false);
  });

  it('prod reads the country the edge itself wrote (x-prom-country, never a client header), strips a client-sent X-Edge-Country and keeps the country out of the log', () => {
    expect(() => prodRender({ headers: undefined })).toThrow(/headers/);
    expect(() => prodRender({ headers: { clientIp: 'x-prom-client-ip', country: 'bad header' } })).toThrow(
      /headers/,
    );
    const file = prod();
    expect(handler(file)).toContain('header_regexp x-prom-country');
    expect(handler(file)).not.toContain('header_regexp X-Edge-Country');
    expect(file).toContain('request_header -X-Edge-*');
    expect(file).toContain('request>headers>x-prom-country delete');
    expect(file).toContain('request>headers>Cf-Ipcountry delete');
    expect(renderCaddyfile({ profile: 'local' })).toContain('request>headers>X-Edge-Country delete');
    expect(renderCaddyfile({ profile: 'local' })).not.toContain('request_header -X-Edge');
  });
});
