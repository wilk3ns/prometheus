import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EDGE_CLIENT_IP_HEADER, EDGE_COUNTRY_HEADER } from '@prometheus/contracts';
import {
  LOG_REDACT_PROD,
  PRIVATE_PATHS,
  STRIPPED_REQUEST_HEADERS,
  WEBHOOK_PATHS,
  servedHosts,
} from '@prometheus/edge-render/matrix.mjs';
import { renderCaddyfile } from '@prometheus/edge-render/render-caddyfile.mjs';
import { DEFAULT_TRUSTED_PROXIES } from '@prometheus/edge-render/trust.mjs';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const DOMAIN = 'prometheusedu.eu';

const base = {
  profile: 'prod' as const,
  domain: DOMAIN,
  mode: 'cloudflare' as const,
  headers: { clientIp: EDGE_CLIENT_IP_HEADER, country: EDGE_COUNTRY_HEADER },
  upstreams: {
    core: 'https://core:8787',
    'ops-api': 'https://ops-api:8788',
    ssr: 'https://web-ssr:7111',
    blob: 'https://minio:9000',
  },
  tls: { cert: '/run/prometheus/secrets/edge_tls_cert.pem', key: '/run/prometheus/secrets/edge_tls_key.pem' },
  upstreamCa: '/run/prometheus/pki/stack-ca.pem',
  trustedProxies: DEFAULT_TRUSTED_PROXIES,
  vendorMode: 'live' as const,
  voiceRegion: 'EU' as const,
  runtimeConfigRoot: '/run/edge/config',
  uploadMaxBytes: 15_728_640,
  blobStore: 's3' as const,
  roots: { public: '/run/edge/public', pay: '/run/edge/public', app: '/srv/dist/app', ops: '/srv/dist/ops' },
};
const render = (over: Record<string, unknown> = {}): string => renderCaddyfile({ ...base, ...over });
const localhost = (over: Record<string, unknown> = {}): string =>
  render({ mode: 'localhost', trustedProxies: [], ...over });
const acme = (over: Record<string, unknown> = {}): string =>
  render({ mode: 'acme', trustedProxies: [], tls: undefined, acmeEmail: 'ops@prometheusedu.eu', ...over });

/** The site blocks of a rendered file, by address. */
function sites(file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of file.matchAll(/^(https?:\/\/[^\s{,]*) \{\n([\s\S]*?)^\}/gm))
    out.set(m[1] ?? '', m[2] ?? '');
  return out;
}
const site = (file: string, host: string): string => sites(file).get(`https://${host}:8443`) ?? '';
const SEVEN = servedHosts(DOMAIN);
const PROXYING = [DOMAIN, `app.${DOMAIN}`, `pay.${DOMAIN}`, `ops.${DOMAIN}`, `hooks.${DOMAIN}`];

describe('[ADR-S-T8-07] the seven hosts', () => {
  it('serves the apex, app., pay., ops., hooks., blob. and www., each over HTTPS inside the container, and nothing else', () => {
    expect(SEVEN).toEqual([
      DOMAIN,
      `pay.${DOMAIN}`,
      `app.${DOMAIN}`,
      `ops.${DOMAIN}`,
      `hooks.${DOMAIN}`,
      `blob.${DOMAIN}`,
      `www.${DOMAIN}`,
    ]);
    const file = render();
    for (const host of SEVEN) expect(sites(file).has(`https://${host}:8443`), host).toBe(true);
    // the HTTP listener redirects exactly these seven names; every other name is a 404 on both ports
    for (const host of SEVEN) expect(file, host).toContain(`http://${host}:8080`);
    expect(file).toMatch(/^http:\/\/:8080 \{/m);
    expect(file).toMatch(/^https:\/\/:8443 \{/m);
  });

  it('the parameters reach the file: the domain, the public port in every redirect, the blob origin in the app CSP', () => {
    const file = render({ domain: 'example.org', publicPort: 9443 });
    expect(file).toContain('redir https://{http.request.host}:9443{uri} 308');
    expect(file).toContain('redir https://example.org:9443{uri} 308');
    expect(file).toContain('https://blob.example.org:9443');
    expect(file).not.toContain(DOMAIN);
    // the default port is not spelled out
    expect(render()).toContain('redir https://{http.request.host}{uri} 308');
  });

  it('the dev edge is the same renderer: the local profile is untouched by every production input', () => {
    expect(renderCaddyfile({ profile: 'local' })).not.toContain('8443');
    expect(renderCaddyfile({ profile: 'local' })).not.toContain('x-prom');
  });
});

describe('[ADR-S-T8-07, P4/P5 ruling 4.6] what a request may say about itself', () => {
  it('the scrub and every handler of a site are ONE route (Caddy sorts separate directives; only a route keeps the written order): nothing but tls, log, the response headers and handle_errors is outside it', () => {
    for (const mode of [render(), localhost(), acme()]) {
      for (const host of PROXYING) {
        const block = site(mode, host);
        const start = block.indexOf('\n\troute {\n');
        const end = block.indexOf('\n\t}\n', start);
        expect(start, host).toBeGreaterThan(-1);
        const outside = block.slice(0, start) + block.slice(end);
        expect(outside, host).not.toMatch(
          /\n\t(handle|request_header|reverse_proxy|redir|respond|file_server|request_body)\b/,
        );
        expect(block.slice(start, end), host).toContain('request_header -X-Prom-*');
      }
    }
  });

  it('every proxying host deletes x-prom-*, the test-hook prefix, x-forwarded-*, cf-*, forwarded and the IP aliases BEFORE the edge writes its two headers', () => {
    for (const mode of [render(), localhost(), acme()]) {
      for (const host of PROXYING) {
        const block = site(mode, host);
        const at = (needle: string): number => block.indexOf(needle);
        for (const header of STRIPPED_REQUEST_HEADERS)
          expect(at(`request_header -${header}`), `${host} ${header}`).toBeGreaterThan(-1);
        // the prefixes the ticket names, by their pattern
        for (const pattern of ['X-Prom-*', 'X-Forwarded-*', 'CF-*', `X-${'Test'}-*`])
          expect(block, `${host} ${pattern}`).toContain(`request_header -${pattern}`);
        expect(at(`request_header ${EDGE_CLIENT_IP_HEADER} "{client_ip}"`), host).toBeGreaterThan(
          at('request_header -X-Prom-*'),
        );
        expect(at('request_header -CF-*'), host).toBeGreaterThan(
          at(`request_header ${EDGE_CLIENT_IP_HEADER}`),
        );
        expect(at('handle @unsafe'), host).toBeGreaterThan(at('request_header -CF-*'));
      }
    }
  });

  it('[R1 HIGH-1][R1 C2 MEDIUM 3] Connection and Upgrade are deleted FIRST on every proxying host, before any header the edge writes (a client could otherwise name it away, or ask for a tunnel)', () => {
    for (const mode of [render(), localhost(), acme()]) {
      for (const host of PROXYING) {
        const block = site(mode, host);
        const at = (needle: string): number => block.indexOf(needle);
        for (const line of ['request_header -Connection', 'request_header -Upgrade']) {
          expect(at(line), `${host}: ${line}`).toBeGreaterThan(at('\troute {'));
          expect(at(line), `${host}: ${line}`).toBeLessThan(at('request_header -X-Prom-*'));
          expect(at(line), `${host}: ${line}`).toBeLessThan(at(`request_header ${EDGE_CLIENT_IP_HEADER}`));
        }
        // no matcher keeps either header for any request: the rule is unconditional
        expect(block, host).not.toMatch(/request_header @\w+ (?:Connection|Upgrade)/i);
        expect(block, host).not.toContain('header_regexp upgrade');
      }
    }
  });

  it('the header names are the shared constants of @prometheus/contracts, and nothing else is ever written under x-prom-', () => {
    expect(EDGE_CLIENT_IP_HEADER).toBe('x-prom-client-ip');
    expect(EDGE_COUNTRY_HEADER).toBe('x-prom-country');
    const written = [...render().matchAll(/^\s*request_header (?:@\w+ )?(x-prom-[a-z-]+) /gm)].map(
      (m) => m[1],
    );
    expect(new Set(written)).toEqual(new Set([EDGE_CLIENT_IP_HEADER, EDGE_COUNTRY_HEADER]));
    // a header name that is not an x-prom-* name is refused at render time
    expect(() => render({ headers: { clientIp: 'x-forwarded-for', country: EDGE_COUNTRY_HEADER } })).toThrow(
      /headers/,
    );
  });

  it('cloudflare mode believes the country only from a trusted peer, only as a pair or T1, and never XX; the other modes believe no cf-* at all', () => {
    const cf = render();
    for (const host of PROXYING.filter((h) => h !== `hooks.${DOMAIN}`)) {
      const block = site(cf, host);
      expect(block).toContain(`remote_ip ${DEFAULT_TRUSTED_PROXIES.join(' ')}`);
      expect(block).toContain('header_regexp cf_country CF-IPCountry ^(?:T1|[A-Z]{2})$');
      expect(block).toContain('not header CF-IPCountry XX');
      expect(block).toContain(
        `request_header @cf_country ${EDGE_COUNTRY_HEADER} "{http.request.header.CF-IPCountry}"`,
      );
    }
    for (const other of [localhost(), acme()]) {
      expect(other).not.toContain('@cf_country');
      expect(other).not.toContain('trusted_proxies');
      expect(other).not.toContain(`request_header @cf ${EDGE_COUNTRY_HEADER}`);
      expect(other).not.toMatch(/request_header [^-].*CF-IPCountry/);
    }
    for (const file of [cf, localhost(), acme()]) expect(file).toContain('\t\tprotocols h1 h2');
    const servers = /servers \{\n([\s\S]*?)\n\t\}/.exec(cf)?.[1] ?? '';
    expect(servers).toContain(`trusted_proxies static ${DEFAULT_TRUSTED_PROXIES.join(' ')}`);
    expect(servers).toContain('trusted_proxies_strict');
    expect(servers).toContain('client_ip_headers CF-Connecting-IP');
  });

  it('the trusted ranges are never 0.0.0.0/0 or ::/0, and a trusting list is refused outside cloudflare mode', () => {
    expect(() => render({ trustedProxies: ['0.0.0.0/0'] })).toThrow(/EDGE_TRUSTED_PROXY_ALL/);
    expect(() => render({ trustedProxies: ['::/0'] })).toThrow(/EDGE_TRUSTED_PROXY_ALL/);
    expect(() => render({ trustedProxies: [] })).toThrow(/EDGE_TRUSTED_PROXY_INVALID/);
    expect(() => localhost({ trustedProxies: ['10.0.0.0/8'] })).toThrow(/EDGE_TRUSTED_PROXY_MODE/);
  });
});

describe('[R1 early read M-9, ENG-T8 1.2] the public surface', () => {
  it('/readyz, /healthz and /api/v1/dev/* are a 404 on every host, ahead of every other handler', () => {
    expect(PRIVATE_PATHS).toEqual([
      '/readyz',
      '/readyz/*',
      '/healthz',
      '/healthz/*',
      '/api/v1/dev',
      '/api/v1/dev/*',
    ]);
    for (const host of SEVEN) {
      const block = site(render(), host);
      expect(block, host).toContain(`@private path ${PRIVATE_PATHS.join(' ')}`);
      expect(block, host).toMatch(/handle @private \{\n\t\t\trespond "not found" 404\n\t\t\}/);
      const first = block.indexOf('handle @private');
      for (const later of ['reverse_proxy', 'file_server', 'redir'])
        if (block.includes(later)) expect(block.indexOf(later), `${host} ${later}`).toBeGreaterThan(first);
    }
    // the store's own paths too, on the blob host
    expect(site(render(), `blob.${DOMAIN}`)).toContain('/minio/*');
    // the loopback health listener is not a public host
    expect(render()).toContain('http://127.0.0.1:2020 {\n\tbind 127.0.0.1');
  });

  it('the Caddy admin API is off and nothing is persisted', () => {
    for (const file of [render(), localhost(), acme()]) {
      expect(file).toMatch(/^\tadmin off$/m);
      expect(file).toMatch(/^\tpersist_config off$/m);
      expect(file).not.toMatch(/^\s*admin (?!off)/m);
    }
  });

  it('access logs drop authorization, cookies, the vendor signatures, the country headers and every query string (signed blob URLs included)', () => {
    const file = render();
    for (const header of [
      'Cookie',
      'Authorization',
      'Stripe-Signature',
      'Svix-Signature',
      'X-Telegram-Bot-Api-Secret-Token',
      'Cf-Ipcountry',
      EDGE_COUNTRY_HEADER,
    ])
      expect(file, header).toContain(`request>headers>${header} delete`);
    expect(file).toContain('resp_headers>Set-Cookie delete');
    expect(file).toContain(
      `request>uri regexp "${LOG_REDACT_PROD.pattern}" "${LOG_REDACT_PROD.replacement}"`,
    );
    const re = new RegExp(LOG_REDACT_PROD.pattern);
    const redact = (uri: string): string => uri.replace(re, LOG_REDACT_PROD.replacement);
    expect(
      redact('/quarantine/doc/ab/q?X-Amz-Algorithm=AWS4&X-Amz-Signature=deadbeef&X-Amz-Credential=k'),
    ).toBe('/quarantine/doc/ab/q?[REDACTED]');
    expect(redact('/api/v1/auth/magic?token=abc')).toBe('/api/v1/auth/magic?[REDACTED]');
    expect(redact('/p/PARENTTOKEN?payment_intent_client_secret=x')).toBe('/p/[REDACTED]');
    expect(redact('/api/v1/public/unsubscribe/TOKEN')).toBe('/api/v1/public/unsubscribe/[REDACTED]');
    // controls: a path with no query is left as it is (the log stays useful)
    expect(redact('/api/v1/matches')).toBe('/api/v1/matches');
    for (const host of SEVEN) expect(site(file, host), host).toContain('import redacted_log');
  });
});

describe('[ADR-S-T8-05, A1 M-8] TLS', () => {
  it("localhost and cloudflare use the static leaf certificate and key paths they are given on every HTTPS site; Caddy's own pki and issuers are never used", () => {
    for (const file of [render(), localhost()]) {
      for (const host of SEVEN)
        expect(site(file, host), host).toContain(`tls ${base.tls.cert} ${base.tls.key}`);
      expect(file).toMatch(/^https:\/\/:8443 \{\n\ttls /m);
      expect(file).not.toMatch(/^\s*pki\b|tls internal|issuer|on_demand|ca_root/m);
    }
  });

  it('acme obtains its own certificates: an account e-mail, no static certificate, redirects handled by the edge itself; a static certificate in acme mode is refused', () => {
    const file = acme();
    expect(file).toContain('email ops@prometheusedu.eu');
    expect(file).toContain('auto_https disable_redirects');
    expect(file).not.toMatch(/^\s*tls /m);
    expect(() => acme({ tls: base.tls })).toThrow(/EDGE_TLS_INPUT_INVALID/);
    expect(() => acme({ acmeEmail: undefined })).toThrow(/EDGE_TLS_INPUT_INVALID/);
    expect(() => localhost({ acmeEmail: 'ops@prometheusedu.eu' })).toThrow(/EDGE_TLS_INPUT_INVALID/);
    expect(() => localhost({ tls: undefined })).toThrow(/EDGE_TLS_INPUT_INVALID/);
  });

  it('every upstream is https and verified against the stack CA: no plain http, no insecure_skip_verify, one trust pool per proxy', () => {
    const file = render();
    expect(file).not.toMatch(/insecure_skip_verify|reverse_proxy http:|reverse_proxy [a-z0-9.-]+:\d+/);
    const proxies = [...file.matchAll(/reverse_proxy (\S+) \{/g)].map((m) => m[1]);
    expect(proxies.length).toBeGreaterThanOrEqual(8);
    for (const target of proxies) expect(target).toMatch(/^https:\/\//);
    expect([...file.matchAll(/tls_trust_pool file \/run\/prometheus\/pki\/stack-ca\.pem/g)]).toHaveLength(
      proxies.length,
    );
    for (const bad of [
      'http://core:8787',
      'core:8787',
      'https://core',
      'https://core:8787/x',
      'https://co re:8787',
    ])
      expect(() => render({ upstreams: { ...base.upstreams, core: bad } }), bad).toThrow(
        /EDGE_UPSTREAM_INVALID/,
      );
  });
});

describe('[A1 M-6] hooks., blob. and www.', () => {
  it('hooks. forwards only the registered webhooks, POST only, at most 1 MiB, to the core', () => {
    const block = site(render(), `hooks.${DOMAIN}`);
    expect(block).toContain('max_size 1048576');
    expect(block).toContain('method POST');
    for (const path of WEBHOOK_PATHS.exact) expect(block).toContain(path);
    expect(block).toContain('/api/v1/webhooks/elevenlabs/tools/*');
    expect(block).toContain('reverse_proxy https://core:8787');
    expect(block).not.toContain('ops-api');
    expect(block).toMatch(/handle \{\n\t\t\trespond "not found" 404/);
    // the parent pay. and student app. hosts never proxy a webhook path
    for (const host of [`app.${DOMAIN}`, `pay.${DOMAIN}`, `ops.${DOMAIN}`, DOMAIN])
      expect(site(render(), host), host).not.toContain('/api/v1/webhooks');
  });

  it('blob. passes reads, accepts a PUT only into quarantine/ with the upload cap, answers 405 to everything else and forwards the Host the browser signed', () => {
    const block = site(render(), `blob.${DOMAIN}`);
    expect(block).toMatch(/@put_quarantine \{\n\t\t\tmethod PUT\n\t\t\tpath \/quarantine\/\*\n\t\t\}/);
    expect(block).toContain('max_size 15728640');
    expect(block).toContain('@read method GET HEAD OPTIONS');
    expect(block).toContain('respond "method not allowed" 405');
    expect(block.match(/header_up Host \{http\.request\.hostport\}/g)).toHaveLength(2);
    expect(block).toContain('reverse_proxy https://minio:9000');
    expect(block).toContain("default-src 'none'; sandbox");
    // the cap follows the input
    expect(render({ uploadMaxBytes: 1000 })).toContain('max_size 1000');
  });

  it('[ADR-S-T8-09] blob. over an Azure account: its own Host, the system roots, the Put Blob type on uploads only, and no `comp` operation', () => {
    const account = 'https://promvault.blob.core.windows.net:443';
    const azure = render({ blobStore: 'azure-blob', upstreams: { ...base.upstreams, blob: account } });
    const block = site(azure, `blob.${DOMAIN}`);
    expect(block.match(/header_up Host promvault\.blob\.core\.windows\.net$/gm)).toHaveLength(2);
    expect(block.match(/header_up x-ms-blob-type BlockBlob$/gm)).toHaveLength(1);
    expect(block.indexOf('x-ms-blob-type')).toBeLessThan(block.indexOf('@read method'));
    // [ADR-S-T8-17] every x-ms-* the client sent is deleted, once, before any handler of the site
    expect(block.match(/^\t+request_header -x-ms-\*$/gm)).toHaveLength(1);
    expect(block.indexOf('request_header -x-ms-*')).toBeLessThan(block.indexOf('handle'));
    expect(block).not.toMatch(/tls_trust_pool|insecure|http\.request\.hostport/);
    expect(block).toMatch(/@operation query comp=\*\n\t+handle @operation \{\n\t+respond "bad request" 400/);
    expect(block.indexOf('@operation')).toBeLessThan(block.indexOf('handle @put_quarantine'));
    // the same limits as over MinIO
    expect(block).toContain('max_size 15728640');
    expect(block).toMatch(/method PUT\n\t+path \/quarantine\/\*/);
    // every other upstream still verifies the stack CA
    expect(site(azure, `app.${DOMAIN}`)).toContain('tls_trust_pool file /run/prometheus/pki/stack-ca.pem');
    // CONTROL: over MinIO there is none of it
    expect(site(render(), `blob.${DOMAIN}`)).not.toMatch(/x-ms-|@operation/);
    expect(() => render({ blobStore: undefined })).toThrow(/blobStore/);
  });

  it('www. is the apex, permanently', () => {
    expect(site(render(), `www.${DOMAIN}`)).toContain(`redir https://${DOMAIN}{uri} 308`);
  });
});

describe('[ENG-T8 1.2 item 3c] vendors and the rehearsal marker', () => {
  const OFF = { stripe: false, turnstile: false, google: false, apple: false, voice: false };
  const VENDOR_HOSTS = /stripe\.com|cloudflare\.com|accounts\.google\.com|apple|elevenlabs|livekit/;

  it('a capability that is off adds no origin to any CSP; all on adds the production set', () => {
    const none = render({ vendors: OFF, voiceRegion: undefined, vendorMode: 'rehearsal' });
    const csp = [...none.matchAll(/>Content-Security-Policy "([^"]*)"/g)].map((m) => m[1] ?? '');
    expect(csp.length).toBeGreaterThanOrEqual(5);
    for (const policy of csp) expect(policy).not.toMatch(VENDOR_HOSTS);
    expect(none).not.toContain('js.stripe.com');
    const all = render({ vendors: undefined });
    expect(all).toMatch(VENDOR_HOSTS);
    expect(site(all, `app.${DOMAIN}`)).toContain('livekit.rtc.eu.residency.elevenlabs.io');
    // voice needs its region; a region without voice is refused
    expect(() => render({ voiceRegion: undefined })).toThrow(/voiceRegion/);
    expect(() => render({ vendors: OFF })).toThrow(/voiceRegion/);
  });

  it('the vendor-mode header is on every response of every host in a rehearsal (error routes and the catch-alls included) and nowhere in live', () => {
    const rehearsal = render({ vendorMode: 'rehearsal' });
    const header = '>X-Prometheus-Vendor-Mode "REHEARSAL"';
    for (const host of SEVEN) expect(site(rehearsal, host), host).toContain(header);
    expect(rehearsal.match(/X-Prometheus-Vendor-Mode "REHEARSAL"/g)!.length).toBeGreaterThanOrEqual(14);
    for (const catchAll of ['http://:8080', 'https://:8443'])
      expect(sites(rehearsal).get(catchAll), catchAll).toContain('X-Prometheus-Vendor-Mode');
    const redirect = rehearsal.slice(rehearsal.indexOf(`http://${DOMAIN}:8080`));
    expect(redirect.slice(0, redirect.indexOf('\n}'))).toContain('>X-Prometheus-Vendor-Mode "REHEARSAL"');
    expect(render()).not.toContain('X-Prometheus-Vendor-Mode');
  });

  it('HSTS is sent except on a localhost edge (the browser keeps it per host, and the plain-http dev edge shares the names)', () => {
    expect(render()).toContain('Strict-Transport-Security');
    expect(acme()).toContain('Strict-Transport-Security');
    expect(localhost()).not.toContain('Strict-Transport-Security');
  });
});

describe('a configured value can never add a directive to the file', () => {
  const hostile = [
    'evil.example}\nadmin on',
    'a b.example',
    'x.example"; respond',
    'Upper.Example',
    '{$SECRET}.example',
    'a.example\r\nreverse_proxy http://169.254.169.254',
  ];

  it('a hostile domain, upstream, path, e-mail or CIDR is refused before anything is written', () => {
    for (const value of hostile)
      expect(() => render({ domain: value }), JSON.stringify(value)).toThrow(/EDGE_DOMAIN_INVALID/);
    for (const value of [...hostile, 'https://core:8787 {\nadmin on'])
      expect(() => render({ upstreams: { ...base.upstreams, ssr: value } })).toThrow();
    for (const value of [
      '/run/x y',
      '/run/x\n}',
      '/run/../etc/passwd',
      'relative',
      '/run/{env.X}',
      '/run/x"',
    ])
      for (const field of ['upstreamCa', 'runtimeConfigRoot'])
        expect(() => render({ [field]: value }), `${field} ${JSON.stringify(value)}`).toThrow(
          /EDGE_PATH_INVALID/,
        );
    expect(() => render({ tls: { cert: '/ok/c.pem', key: '/k\n}\nadmin on' } })).toThrow(/EDGE_PATH_INVALID/);
    expect(() => render({ roots: { ...base.roots, app: '/srv\n}' } })).toThrow(/EDGE_PATH_INVALID/);
    for (const value of ['a@b\nadmin on', 'x{y}@b.example', 'no-at.example'])
      expect(() => acme({ acmeEmail: value })).toThrow(/EDGE_TLS_INPUT_INVALID/);
    for (const value of ['1.2.3.4/8\nadmin on', '1.2.3.4/8 {', 'x'])
      expect(() => render({ trustedProxies: [value] })).toThrow(/EDGE_TRUSTED_PROXY_INVALID/);
    // control: plain values render
    expect(() =>
      render({
        domain: 'example.org',
        upstreams: { ...base.upstreams, ssr: 'https://web-ssr.internal:7111' },
      }),
    ).not.toThrow();
  });
});

describe('[IMAGE_TEST_HOOK] the renderer package carries no test-hook bytes into the image', () => {
  it('no file of deploy/edge spells the test-hook header prefix or a local-fake name (the prefix is built from parts)', () => {
    const dir = join(REPO, 'deploy', 'edge');
    for (const name of readdirSync(dir).filter((n) => /\.m?js$|\.mjs$/.test(n))) {
      const text = readFileSync(join(dir, name), 'utf8');
      for (const needle of [
        `x-${'test'}-`,
        'stripe-fake',
        'turnstile-fake',
        `MOCK${'_'}OIDC`,
        `/api/v1/${'dev'}/`,
      ])
        expect(text.toLowerCase().includes(needle.toLowerCase()), `${name} ${needle}`).toBe(false);
    }
  });
});

describe('[ADR-S-T8-07] the webhook list is the core route table', () => {
  it('every /api/v1/webhooks/* path the core declares is listed for hooks., and nothing else is', () => {
    const routes = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? routes(join(dir, e.name)) : /\.ts$/.test(e.name) ? [join(dir, e.name)] : [],
      );
    const declared = new Set<string>();
    for (const file of routes(join(REPO, 'apps', 'core', 'src')))
      for (const m of readFileSync(file, 'utf8').matchAll(/path: '(\/api\/v1\/webhooks\/[^']+)'/g))
        declared.add(m[1] ?? '');
    const listed = new Set([...WEBHOOK_PATHS.exact, ...WEBHOOK_PATHS.prefix.map((p) => `${p}/:tool`)]);
    expect(declared).toEqual(listed);
    expect(declared.size).toBeGreaterThanOrEqual(5);
  });
});
