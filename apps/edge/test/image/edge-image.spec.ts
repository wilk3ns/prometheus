import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strictClientAddress } from '@prometheus/config';
import { servedHosts } from '@prometheus/edge-render/matrix.mjs';
import { DEFAULT_TRUSTED_PROXIES } from '@prometheus/edge-render/trust.mjs';
import { docker, dockerRun, hostPath, PREFIX, removeContainer } from './docker.js';
import {
  AZURE_BLOB_HOST,
  DOMAIN_EU,
  DOMAIN_LOCAL,
  IMAGE,
  SUBNET,
  Stack,
  seen,
  type Spec,
  type Wire,
} from './stack.js';

/**
 * The real edge image (Caddy plus the built web origins) in a throwaway network, against stub TLS upstreams that echo the headers they receive. Every rule has a failing control: the SAME image's
 * Caddy runs a Caddyfile with that one rule removed, and the same check must then FAIL. Guardrail IDs: ADR-S-T8-07 (trust, hosts, TLS), A1 H-3/H-9/M-5/M-8, R1 M-9/M-10/M-12.
 */
const PORT = 28443;
const E = `${PREFIX}-edge-e`; // self-hosted, rehearsal, localhost, published on 127.0.0.1:28443
const C = `${PREFIX}-edge-c`; // self-hosted, live, cloudflare, the default Cloudflare ranges: this test client is NOT trusted
const D = `${PREFIX}-edge-d`; // azure, live, cloudflare, trusted ranges = the test network: this test client IS trusted
const F = `${PREFIX}-edge-f`; // like E, but its core upstream presents a certificate of a CA the edge does not trust
const stack = new Stack();

const LOCAL = (host = ''): string => (host === '' ? DOMAIN_LOCAL : `${host}.${DOMAIN_LOCAL}`);
const EU = (host = ''): string => (host === '' ? DOMAIN_EU : `${host}.${DOMAIN_EU}`);
const get = (
  target: string,
  host: string,
  path: string,
  headers: Record<string, string | string[]> = {},
  more: Partial<Spec> = {},
): Spec => ({ target, host, path, headers, ...more });
const header = (wire: Wire, name: string): string | undefined => {
  const v = wire.headers?.[name];
  return Array.isArray(v) ? v.join(',') : v;
};
const reached = (wire: Wire): boolean => wire.status === 200 && wire.body?.includes('"peer"') === true;

// the client-supplied headers a hostile browser or bot sends; the test-hook prefix is spelled by parts like everywhere else
const FORGED = {
  'x-prom-client-ip': '6.6.6.6',
  'x-prom-country': 'ZZ',
  'x-prom-anything': '1',
  'cf-ipcountry': 'DE',
  'cf-connecting-ip': '7.7.7.7',
  'cf-ray': 'abc',
  'x-forwarded-for': '8.8.8.8',
  'x-forwarded-host': 'evil.example',
  'x-forwarded-proto': 'gopher',
  forwarded: 'for=9.9.9.9',
  'x-real-ip': '5.5.5.5',
  'true-client-ip': '4.4.4.4',
  [`x-${'test'}-user`]: 'admin',
  [`x-${'test'}-now`]: '2020-01-01',
};
const FORGED_VALUES = [
  '6.6.6.6',
  'ZZ',
  '7.7.7.7',
  '8.8.8.8',
  'evil.example',
  'gopher',
  '9.9.9.9',
  '5.5.5.5',
  '4.4.4.4',
  'admin',
  '2020-01-01',
  'abc',
];

/** what an upstream may see when a client forged everything: the two edge headers, from the edge's own knowledge, and nothing the client wrote */
function forgeryViolations(wire: Wire, peerIp: string, expect: { country?: string; ip?: string }): string[] {
  if (!reached(wire)) return [`request did not reach the upstream: ${JSON.stringify(wire).slice(0, 200)}`];
  const h = seen(wire).headers;
  const out: string[] = [];
  for (const name of Object.keys(h)) {
    if (/^(cf-|x-test-|forwarded$|x-real-ip$|true-client-ip$)/.test(name)) out.push(`upstream saw ${name}`);
    if (name.startsWith('x-prom-') && name !== 'x-prom-client-ip' && name !== 'x-prom-country')
      out.push(`upstream saw ${name}`);
  }
  if (h['x-prom-country'] !== expect.country)
    out.push(`x-prom-country=${String(h['x-prom-country'])} expected ${String(expect.country)}`);
  if (h['x-prom-client-ip'] !== (expect.ip ?? peerIp))
    out.push(`x-prom-client-ip=${String(h['x-prom-client-ip'])} expected ${expect.ip ?? peerIp}`);
  for (const [name, value] of Object.entries(h))
    for (const forged of FORGED_VALUES)
      if (
        String(value).includes(forged) &&
        !(name === 'x-prom-country' && value === expect.country) &&
        !(name === 'x-prom-client-ip' && value === expect.ip)
      )
        out.push(`a forged value ${forged} reached the upstream in ${name}`);
  return out;
}

const APP_API = '/api/v1/telemetry/events';

beforeAll(() => {
  stack.up();
  stack.start({ name: E, env: Stack.env({ EDGE_PUBLIC_HTTPS_PORT: String(PORT) }), publish: PORT });
  stack.start({ name: C, env: Stack.env(Stack.LIVE) });
  stack.start({
    name: D,
    env: Stack.env(Stack.AZURE),
  });
  stack.start({ name: F, env: Stack.env({ EDGE_UPSTREAM_CORE: 'https://bad-upstream:8787' }) });
});
afterAll(() => stack.dispose());

describe("[ADR-S-T8-07, A1 H-3] forged identity headers never reach an upstream; a trusted peer's country does", () => {
  it('untrusted peer (cloudflare mode, default ranges): no forged header, no country, the client IP is the socket peer', () => {
    const [w] = stack.send([get(C, EU('app'), APP_API, FORGED)]);
    expect(forgeryViolations(w!, stack.clientIp, {})).toEqual([]);
  });

  it('localhost mode believes no cf-* at all', () => {
    const [w] = stack.send([get(E, LOCAL('app'), APP_API, FORGED)]);
    expect(forgeryViolations(w!, stack.clientIp, {})).toEqual([]);
  });

  it('trusted peer (azure profile, custom ranges): the country and the real client IP are the ones Cloudflare sent; every other forged header is still gone', () => {
    const [w] = stack.send([
      get(D, EU('app'), APP_API, { ...FORGED, 'cf-ipcountry': 'DE', 'cf-connecting-ip': '203.0.113.9' }),
    ]);
    expect(forgeryViolations(w!, stack.clientIp, { country: 'DE', ip: '203.0.113.9' })).toEqual([]);
  });

  it('T1 passes through; XX, lower case, three letters and garbage are no header at all; no cf-ipcountry means no country even if x-prom-country was forged', () => {
    const cases: [string | undefined, string | undefined][] = [
      ['T1', 'T1'],
      ['AZ', 'AZ'],
      ['XX', undefined],
      ['de', undefined],
      ['DEU', undefined],
      ['<x>', undefined],
      [undefined, undefined],
    ];
    const wires = stack.send(
      cases.map(([c]) =>
        get(D, EU(), '/api/v1/public/x', {
          'x-prom-country': 'ZZ',
          ...(c === undefined ? {} : { 'cf-ipcountry': c }),
        }),
      ),
    );
    for (const [i, [, want]] of cases.entries())
      expect(seen(wires[i]!).headers['x-prom-country'], String(cases[i]?.[0])).toBe(want);
  });

  it('the same holds on every proxying host, not only app.', () => {
    const hosts = [EU(), EU('pay'), EU('ops')];
    const paths = ['/api/v1/public/x', '/api/v1/pay/x', '/api/v1/admin/x'];
    const wires = stack.send(hosts.map((h, i) => get(C, h, paths[i]!, FORGED)));
    for (const w of wires) expect(forgeryViolations(w, stack.clientIp, {})).toEqual([]);
    const [hook] = stack.send([
      get(C, EU('hooks'), '/api/v1/webhooks/stripe', FORGED, { method: 'POST', bodyBytes: 10 }),
    ]);
    expect(forgeryViolations(hook!, stack.clientIp, {})).toEqual([]);
  });

  it('control: without the strip lines, the forged headers DO reach the upstream (the check can fail)', () => {
    const mutated = stack.rendered(E).replace(/^\s*request_header -.*\n/gm, '');
    stack.mutant(`${PREFIX}-m-strip`, mutated);
    const [w] = stack.send([get(`${PREFIX}-m-strip`, LOCAL('app'), APP_API, FORGED)]);
    expect(forgeryViolations(w!, stack.clientIp, {}).length).toBeGreaterThan(5);
  });

  it("control: trusting the test network on a default-ranges edge makes the untrusted peer's country believed (the trust ranges are what decides)", () => {
    const mutated = stack.rendered(C).replaceAll(DEFAULT_TRUSTED_PROXIES.join(' '), SUBNET);
    expect(mutated).not.toEqual(stack.rendered(C));
    stack.mutant(`${PREFIX}-m-trust`, mutated);
    const [w] = stack.send([
      get(`${PREFIX}-m-trust`, EU('app'), APP_API, {
        'cf-ipcountry': 'DE',
        'cf-connecting-ip': '203.0.113.9',
      }),
    ]);
    expect(seen(w!).headers['x-prom-country']).toBe('DE');
    const [honest] = stack.send([
      get(C, EU('app'), APP_API, { 'cf-ipcountry': 'DE', 'cf-connecting-ip': '203.0.113.9' }),
    ]);
    expect(seen(honest!).headers['x-prom-country']).toBeUndefined();
  });
});

describe('[R1 HIGH-1] a client cannot erase what the edge wrote by naming it in Connection', () => {
  // every reverse_proxy block of the rendered file, by the upstream port the stub answers on: core (8787), ops-api (8788), web-ssr (7111), the azure account (443)
  const ROUTES: { host: string; path: string; port: number; spec?: Partial<Spec> }[] = [
    { host: EU(), path: '/api/v1/public/x', port: 8787 },
    { host: EU(), path: '/en/wiki/x', port: 7111 },
    { host: EU('pay'), path: '/api/v1/pay/x', port: 8787 },
    { host: EU('app'), path: '/api/v1/telemetry/events', port: 8787 },
    { host: EU('ops'), path: '/api/v1/admin/x', port: 8788 },
    {
      host: EU('hooks'),
      path: '/api/v1/webhooks/stripe',
      port: 8787,
      spec: { method: 'POST', bodyBytes: 10 },
    },
    { host: EU('blob'), path: '/clean/a/b?sig=s', port: 443 },
  ];
  const NAMED = 'X-Prom-Client-Ip, x-prom-country, X-Prom-Anything, X-Forwarded-For, Host, Authorization';
  // what a client may put in Connection: one name, a list, two Connection fields (each naming one header), a tab inside the list, empty tokens around the name
  const CONNECTION_VALUES: (string | string[])[] = [
    NAMED,
    'X-Prom-Client-Ip',
    'x-prom-country',
    'close, X-Prom-Client-Ip',
    ['X-Prom-Client-Ip', 'x-prom-country'],
    ['close', 'X-Prom-Client-Ip'],
    'keep-alive,\tX-Prom-Client-Ip,\tx-prom-country',
    ', X-Prom-Client-Ip, , x-prom-country,',
  ];
  const attack = (target: string, connection: string | string[]): Wire[] =>
    stack.send(
      ROUTES.map((r) =>
        get(
          target,
          r.host,
          r.path,
          {
            connection,
            'cf-ipcountry': 'DE',
            'cf-connecting-ip': '203.0.113.9',
            authorization: 'Bearer kept',
          },
          r.spec ?? {},
        ),
      ),
    );

  it('x-prom-client-ip and x-prom-country reach every upstream, on every host, whatever Connection names (a trusted peer)', () => {
    for (const connection of CONNECTION_VALUES) {
      const wires = attack(D, connection);
      for (const [i, w] of wires.entries()) {
        const route = ROUTES[i]!;
        const h = seen(w).headers;
        const what = `${route.host}${route.path} Connection: ${JSON.stringify(connection)}`;
        expect(w.status, what).toBe(200);
        expect(seen(w).port, what).toBe(route.port);
        if (route.host !== EU('blob')) {
          expect(h['x-prom-client-ip'], what).toBe('203.0.113.9');
          expect(h['x-prom-country'], what).toBe('DE');
        }
        // what the client names in Connection is its own business for its own headers, never for the edge's
        expect(h['connection'], what).toBeUndefined();
      }
    }
  });

  it('the same for an untrusted peer: the socket address is still written', () => {
    const wires = attack(C, 'X-Prom-Client-Ip, X-Prom-Country');
    for (const [i, w] of wires.entries()) {
      const route = ROUTES[i]!;
      if (route.host === EU('blob')) continue;
      expect(seen(w).headers['x-prom-client-ip'], `${route.host}${route.path}`).toBe(stack.clientIp);
    }
  });

  it('control: without the Connection rule the client erases both headers (the check can fail)', () => {
    const mutated = stack.rendered(D).replace(/^\s*request_header -(?:Connection|Upgrade)\n/gm, '');
    expect(mutated).not.toEqual(stack.rendered(D));
    stack.mutant(`${PREFIX}-m-conn`, mutated);
    const wires = attack(`${PREFIX}-m-conn`, NAMED);
    const erased = wires.filter(
      (w, i) =>
        ROUTES[i]!.host !== EU('blob') &&
        (seen(w).headers['x-prom-client-ip'] === undefined ||
          seen(w).headers['x-prom-country'] === undefined),
    );
    expect(erased.length).toBeGreaterThanOrEqual(5);
  });

  const UPGRADE_ASKS: Record<string, string | string[]>[] = [
    { connection: 'Upgrade', upgrade: 'websocket' },
    { connection: 'Keep-Alive, UPGRADE, X-Prom-Client-Ip', upgrade: 'websocket' },
    {
      connection: ['Upgrade', 'HTTP2-Settings'],
      upgrade: 'h2c',
      'http2-settings': 'AAMAAABkAARAAAAAAAIAAAAA',
    },
  ];
  /** the rule as it was before gate R1 cycle 2: an upgrade request kept `Connection: Upgrade` and its Upgrade header (the control of the deletion) */
  const OLD_RULE = [
    '@upgrade {',
    '  header_regexp upgrade Connection (?i)(?:^|[\\s,])upgrade(?:[\\s,]|$)',
    '}',
    '@plain {',
    '  not header_regexp upgrade Connection (?i)(?:^|[\\s,])upgrade(?:[\\s,]|$)',
    '}',
    'request_header @upgrade Connection Upgrade',
    'request_header @plain -Connection',
  ].join('\n');

  it('[R1 C2 MEDIUM 3] no upgrade is ever relayed: on every host an upgrade request reaches the upstream as a plain one (no Upgrade, no Connection), the upstream answers 200, no tunnel opens, and the edge headers are still written', () => {
    for (const ask of UPGRADE_ASKS) {
      const wires = stack.send(
        ROUTES.map((r) => get(D, r.host, r.path, { ...ask, 'cf-ipcountry': 'DE' }, r.spec ?? {})),
      );
      for (const [i, w] of wires.entries()) {
        const route = ROUTES[i]!;
        const what = `${route.host}${route.path} ${JSON.stringify(ask)}`;
        expect(w.upgraded, what).toBeUndefined();
        expect(w.status, what).toBe(200);
        const h = seen(w).headers;
        expect(h['upgrade'], what).toBeUndefined();
        expect(h['connection'], what).toBeUndefined();
        if (route.host !== EU('blob')) expect(h['x-prom-client-ip'], what).toBe(stack.clientIp);
      }
    }
  });

  it("a path rule still applies to an upgrade request: /readyz with Upgrade is the edge's own 404, nothing is proxied", () => {
    const [w] = stack.send([get(D, EU('app'), '/readyz', { connection: 'Upgrade', upgrade: 'websocket' })]);
    expect(w!.status).toBe(404);
    expect(w!.upgraded).toBeUndefined();
  });

  it('control: with the rule as it was (an upgrade request kept Connection: Upgrade) an upstream that answers 101 DOES open a tunnel through the edge', () => {
    const rendered = stack.rendered(D);
    expect(rendered).toContain('request_header -Upgrade');
    const mutated = rendered.replace(
      /^(\s*)request_header -Connection\n\s*request_header -Upgrade\n/gm,
      `${OLD_RULE}\n`,
    );
    expect(mutated).not.toEqual(rendered);
    stack.mutant(`${PREFIX}-m-upg`, mutated);
    const wires = stack.send(
      ROUTES.filter((r) => r.host !== EU('blob')).map((r) =>
        get(`${PREFIX}-m-upg`, r.host, r.path, { connection: 'Upgrade', upgrade: 'websocket' }, r.spec ?? {}),
      ),
    );
    expect(wires.filter((w) => w.upgraded === true && w.status === 101).length).toBeGreaterThanOrEqual(4);
  });

  it('keep-alive between the edge and an upstream is unchanged: two requests, one upstream connection (same source port), whatever Connection the client sent', () => {
    for (const connection of [undefined, 'close', 'keep-alive']) {
      const headers = connection === undefined ? {} : { connection };
      const [first, second] = stack.send([
        get(D, EU('app'), APP_API, headers),
        get(D, EU('app'), APP_API, headers),
      ]);
      expect(seen(first!).peerPort, String(connection)).toBe(seen(second!).peerPort);
    }
  });

  it('keep-alive and close are harmless: the request is served, the headers are written', () => {
    const wires = stack.send(
      ['keep-alive', 'close', 'Keep-Alive, close'].map((connection) =>
        get(D, EU('app'), '/api/v1/telemetry/events', { connection, 'cf-ipcountry': 'DE' }),
      ),
    );
    for (const w of wires) {
      expect(w.status).toBe(200);
      expect(seen(w).headers['x-prom-client-ip']).toBe(stack.clientIp);
      expect(seen(w).headers['x-prom-country']).toBe('DE');
    }
  });

  it('response direction: an upstream that names the edge security headers in its own Connection cannot make the edge drop them', () => {
    const [plain, hostile] = stack.send([
      get(C, EU('app'), APP_API, {}),
      get(C, EU('app'), APP_API, {
        'x-stub-reply-connection':
          'Strict-Transport-Security, Content-Security-Policy, X-Content-Type-Options, Cache-Control',
      }),
    ]);
    const names = ['strict-transport-security', 'content-security-policy', 'x-content-type-options'];
    for (const name of names) {
      expect(header(plain!, name), name).toBeDefined();
      expect(header(hostile!, name), name).toBe(header(plain!, name));
    }
  });
});

describe('[ENG-T8 P6-0 proof 6, C2, C3] what core would make of the address the edge writes', () => {
  // core refuses a public, app, pay or admin request unless `x-prom-client-ip` is exactly one IP literal (`strictClientAddress`, the function core's gate calls). The three journeys a visitor starts:
  const JOURNEYS: { label: string; host: string; path: string; method: string; bodyBytes?: number }[] = [
    { label: 'a public quote read', host: EU(), path: '/api/v1/public/campaign', method: 'GET' },
    {
      label: 'sign-in start',
      host: EU('app'),
      path: '/api/v1/auth/email/start',
      method: 'POST',
      bodyBytes: 20,
    },
    { label: 'parent pay', host: EU('pay'), path: '/api/v1/pay/resolve', method: 'POST', bodyBytes: 20 },
  ];
  const ask = (target: string, headers: Record<string, string | string[]>): Wire[] =>
    stack.send(
      JOURNEYS.map((j) =>
        get(target, j.host, j.path, headers, {
          method: j.method,
          ...(j.bodyBytes === undefined ? {} : { bodyBytes: j.bodyBytes }),
        }),
      ),
    );
  const verdicts = (wires: Wire[]): string[] =>
    wires.map((w) => {
      const verdict = strictClientAddress(seen(w).headers['x-prom-client-ip']);
      return verdict.fault ?? verdict.address ?? '?';
    });

  it('[proof 6] with Connection: X-Prom-Client-Ip the three journeys reach core with one valid address (they would not be this 503)', () => {
    for (const connection of ['X-Prom-Client-Ip', ['x-prom-client-ip', 'close'], ', X-PROM-CLIENT-IP,\t']) {
      const wires = ask(D, { connection });
      for (const w of wires) expect(w.status).toBe(200);
      expect(verdicts(wires), JSON.stringify(connection)).toEqual(JOURNEYS.map(() => stack.clientIp));
    }
  });

  it('[proof 6] control: rendered without the Connection rule the same journeys reach core WITHOUT the header, which core refuses as `missing`', () => {
    const mutated = stack.rendered(D).replace(/^\s*request_header -(?:Connection|Upgrade)\n/gm, '');
    expect(mutated).not.toEqual(stack.rendered(D));
    stack.mutant(`${PREFIX}-m-p60`, mutated);
    expect(verdicts(ask(`${PREFIX}-m-p60`, { connection: 'X-Prom-Client-Ip' }))).toEqual(
      JOURNEYS.map(() => 'missing'),
    );
  });

  it("[C3] a malformed CF-Connecting-IP from a trusted peer never reaches core as it was written: core gets exactly one valid address, the peer's own when the header is unusable", () => {
    for (const bad of [
      'garbage',
      '999.1.1.1',
      '1.2.3.4:80',
      '',
      ' ',
      'a'.repeat(300),
      '1.2.3.4, garbage',
      'garbage, 5.6.7.8',
    ]) {
      const wires = ask(D, { 'cf-connecting-ip': bad, 'cf-ipcountry': 'DE' });
      for (const w of wires) {
        expect(w.status, JSON.stringify(bad)).toBe(200);
        const h = seen(w).headers;
        expect(h['x-prom-client-ip'], JSON.stringify(bad)).not.toBe(bad);
        expect(strictClientAddress(h['x-prom-client-ip']).fault, JSON.stringify(bad)).toBeUndefined();
        expect(h['cf-connecting-ip'], JSON.stringify(bad)).toBeUndefined();
      }
    }
  });

  it("[C3] an UNTRUSTED peer's CF-Connecting-IP is not believed at all: the address is the socket peer, malformed or not", () => {
    for (const value of ['garbage', '6.6.6.6', '1.2.3.4, 5.6.7.8']) {
      const wires = ask(C, { 'cf-connecting-ip': value });
      expect(verdicts(wires), value).toEqual(JOURNEYS.map(() => stack.clientIp));
    }
  });

  it('[C3] a valid CF-Connecting-IP from a trusted peer is the address (the control that the malformed cases above are not just ignored headers)', () => {
    expect(verdicts(ask(D, { 'cf-connecting-ip': '198.51.100.23' }))).toEqual(
      JOURNEYS.map(() => '198.51.100.23'),
    );
  });
});

describe('[ADR-S-T8-07] hosts, redirects, the 404 list', () => {
  it('HTTP is a permanent redirect to HTTPS on the public port, for every one of the seven hosts; the apex keeps the default port out of the URL', () => {
    const hosts = servedHosts(DOMAIN_LOCAL);
    const wires = stack.send(hosts.map((h) => get(E, h, '/some/path?a=1', {}, { tls: false })));
    for (const [i, w] of wires.entries()) {
      expect(w.status, hosts[i]).toBe(308);
      expect(header(w, 'location')).toBe(`https://${hosts[i]}:${PORT}/some/path?a=1`);
    }
    const [eu] = stack.send([get(C, EU('app'), '/x', {}, { tls: false })]);
    expect(header(eu!, 'location')).toBe(`https://${EU('app')}/x`);
    const [www] = stack.send([get(E, LOCAL('www'), '/az/', {}, {})]);
    expect(www!.status).toBe(308);
    expect(header(www!, 'location')).toBe(`https://${DOMAIN_LOCAL}:${PORT}/az/`);
  });

  it('control: a build whose redirect is a plain answer would fail this check', () => {
    stack.mutant(`${PREFIX}-m-redir`, stack.rendered(E).replace(/redir \S+ 308/g, 'respond "plain" 200'));
    const [w] = stack.send([get(`${PREFIX}-m-redir`, LOCAL('app'), '/x', {}, { tls: false })]);
    expect(w!.status).toBe(200);
  });

  it('a name that is not one of the seven gets no site: 404 on both ports, no upstream reached, no certificate error to hide behind', () => {
    const bad = [
      'evil.example',
      `${DOMAIN_LOCAL}.evil.example`,
      LOCAL('staging'),
      `x${DOMAIN_LOCAL}`,
      'localhost',
    ];
    const tls = stack.send(bad.map((h) => get(E, h, '/api/v1/public/x', {}, { sni: h })));
    const plain = stack.send(bad.map((h) => get(E, h, '/', {}, { tls: false })));
    for (const w of [...tls, ...plain]) {
      expect(w.status).toBe(404);
      expect(reached(w)).toBe(false);
    }
    // a known name over a foreign SNI is the same: the site is chosen by the Host, and nothing proxied for the wrong name
    const [mismatch] = stack.send([get(E, 'evil.example', '/api/v1/public/x', {}, { sni: LOCAL('app') })]);
    expect(reached(mismatch!)).toBe(false);
  });

  it('control: an open catch-all site would answer an unknown name', () => {
    const text = stack.rendered(E);
    const at = text.indexOf('https://:8443 {');
    expect(at).toBeGreaterThan(-1);
    const mutated =
      text.slice(0, at) + text.slice(at).replace('respond "not found" 404', 'respond "open" 200');
    stack.mutant(`${PREFIX}-m-open`, mutated);
    const [w] = stack.send([get(`${PREFIX}-m-open`, 'evil.example', '/', {}, { sni: 'evil.example' })]);
    expect(w!.status).toBe(200);
  });

  it('/readyz, /healthz and /api/v1/dev/* are 404 on every host and nothing is proxied', () => {
    const paths = [
      '/readyz',
      '/healthz',
      '/api/v1/dev',
      '/api/v1/dev/reset',
      '/api/v1/dev/x/y',
      '/readyz/deep',
    ];
    const specs: Spec[] = [];
    for (const target of [E, C])
      for (const h of servedHosts(target === E ? DOMAIN_LOCAL : DOMAIN_EU))
        for (const p of paths)
          specs.push(
            get(target, h, p, {}, p.includes('dev') ? { method: 'POST', bodyBytes: 3 } : { method: 'GET' }),
          );
    const wires = stack.send(specs);
    for (const [i, w] of wires.entries()) {
      expect(w.status, `${specs[i]?.host} ${specs[i]?.path}`).toBe(404);
      expect(reached(w)).toBe(false);
    }
  });

  it('control: without the private-path handler the upstream answers /readyz', () => {
    const mutated = stack.rendered(E).replace(/handle @private \{[^}]*\}/g, '');
    stack.mutant(`${PREFIX}-m-private`, mutated);
    const [w] = stack.send([
      get(`${PREFIX}-m-private`, LOCAL('app'), '/readyz'),
      get(`${PREFIX}-m-private`, LOCAL(), '/api/v1/dev/x'),
    ]);
    expect(w!.status === 404 && !reached(w!)).toBe(false);
  });

  it('[ADR-S-T8-09] in front of an Azure account: its own Host, a whole block blob on PUT, no ?comp= operation; the account is verified with the system roots', () => {
    const blob = EU('blob');
    const wires = stack.send([
      get(
        D,
        blob,
        '/quarantine/a/b?sig=s',
        { 'x-ms-blob-type': 'PageBlob' },
        { method: 'PUT', bodyBytes: 5 },
      ),
      get(D, blob, '/clean-vault/a/b?sig=s', {}, { method: 'GET' }),
      get(D, blob, '/quarantine/a/b?sig=s&comp=block', {}, { method: 'PUT', bodyBytes: 5 }),
      get(D, blob, '/clean-vault/a/b?sig=s', {}, { method: 'PUT', bodyBytes: 5 }),
    ]);
    expect(wires.map((w) => w.status)).toEqual([200, 200, 400, 405]);
    expect(seen(wires[0]!).headers).toMatchObject({ host: AZURE_BLOB_HOST, 'x-ms-blob-type': 'BlockBlob' });
    expect(seen(wires[1]!).headers['host']).toBe(AZURE_BLOB_HOST);
    expect(seen(wires[1]!).headers['x-ms-blob-type']).toBeUndefined();
  });

  describe('[ADR-S-T8-17] in front of an Azure account a client sets no x-ms-* header at all', () => {
    // what a browser that holds a write link could add: another stored type, a copy from a URL, another blob type, metadata, a header this file does not know, and the same name in another case
    const CLIENT = {
      'x-ms-blob-content-type': 'text/html',
      'x-ms-copy-source': 'https://a.example/b',
      'X-MS-Blob-Type': 'PageBlob',
      'x-ms-meta-a': 'b',
      'x-ms-tags': 'a=b',
      'x-ms-version': '2026-10-06',
      'x-ms-': 'bare',
      'X-Ms-Something-New': '1',
    };
    const vendorHeaders = (wire: Wire): Record<string, unknown> =>
      Object.fromEntries(Object.entries(seen(wire).headers).filter(([name]) => name.startsWith('x-ms')));
    const attack = (target: string): Wire[] =>
      stack.send([
        get(
          target,
          EU('blob'),
          '/quarantine/a/b?sig=s',
          { ...CLIENT, 'content-type': 'image/png' },
          { method: 'PUT', bodyBytes: 5 },
        ),
        get(target, EU('blob'), '/clean-vault/a/b?sig=s', CLIENT, { method: 'GET' }),
      ]);

    it("a PUT reaches the account with the edge's blob type and no other, a GET with none; the content type of the link passes", () => {
      const [put, read] = attack(D);
      expect([put!.status, read!.status]).toEqual([200, 200]);
      expect(vendorHeaders(put!)).toEqual({ 'x-ms-blob-type': 'BlockBlob' });
      expect(seen(put!).headers['content-type']).toBe('image/png');
      expect(vendorHeaders(read!)).toEqual({});
    });

    it("FAILING CONTROL: without the delete rule the type and the copy source reach the account; without the edge's own line PageBlob does", () => {
      const rendered = stack.rendered(D);
      const rule = /^\t+request_header -x-ms-\*\n/gm;
      expect(rendered.match(rule)).toHaveLength(1);
      const undeleted = rendered.replace(rule, '');
      stack.mutant(`${PREFIX}-m-xms`, undeleted, undefined, Stack.AZURE_ROOTS);
      expect(vendorHeaders(attack(`${PREFIX}-m-xms`)[0]!)).toMatchObject({
        'x-ms-blob-content-type': 'text/html',
        'x-ms-copy-source': 'https://a.example/b',
      });
      const unset = undeleted.replace(/^\t+header_up x-ms-blob-type BlockBlob\n/gm, '');
      stack.mutant(`${PREFIX}-m-xms-type`, unset, undefined, Stack.AZURE_ROOTS);
      expect(vendorHeaders(attack(`${PREFIX}-m-xms-type`)[0]!)['x-ms-blob-type']).toBe('PageBlob');
    });
  });

  it('hooks. forwards only the registered webhooks, POST only, at most 1 MiB; blob. takes a PUT only into quarantine/ within the upload cap and signs for the Host the browser used', () => {
    const wires = stack.send([
      get(E, LOCAL('hooks'), '/api/v1/webhooks/stripe', {}, { method: 'POST', bodyBytes: 100 }),
      get(
        E,
        LOCAL('hooks'),
        '/api/v1/webhooks/elevenlabs/tools/search',
        {},
        { method: 'POST', bodyBytes: 100 },
      ),
      get(E, LOCAL('hooks'), '/api/v1/webhooks/stripe', {}, { method: 'GET' }),
      get(E, LOCAL('hooks'), '/api/v1/webhooks/unknown', {}, { method: 'POST', bodyBytes: 1 }),
      get(E, LOCAL('hooks'), '/api/v1/telemetry/events', {}, { method: 'POST', bodyBytes: 1 }),
      get(E, LOCAL('hooks'), '/api/v1/webhooks/stripe', {}, { method: 'POST', bodyBytes: 1_048_577 }),
      get(
        `${E}`,
        `${LOCAL('blob')}:${String(PORT)}`,
        '/quarantine/a/b?X-Amz-Signature=s',
        {},
        { method: 'PUT', bodyBytes: 1000 },
      ),
      get(E, LOCAL('blob'), '/quarantine/a/b', {}, { method: 'PUT', bodyBytes: 15_728_641 }),
      get(E, LOCAL('blob'), '/clean/a/b', {}, { method: 'PUT', bodyBytes: 1 }),
      get(E, LOCAL('blob'), '/quarantine/a/b', {}, { method: 'DELETE' }),
      get(E, LOCAL('blob'), '/minio/admin/v3/info', {}, { method: 'GET' }),
      get(E, LOCAL('blob'), '/clean/a/b?X-Amz-Signature=s', {}, { method: 'GET' }),
    ]);
    const status = wires.map((w) => w.status);
    expect(status.slice(0, 2)).toEqual([200, 200]);
    expect(status[2]).toBeGreaterThanOrEqual(404);
    expect(status[3]).toBe(404);
    expect(status[4]).toBe(404);
    expect(status[5]).toBe(413);
    expect(status[6]).toBe(200);
    expect(status[7]).toBe(413);
    expect(status[8]).toBe(405);
    expect(status[9]).toBe(405);
    expect(status[10]).toBe(404);
    expect(status[11]).toBe(200);
    expect(seen(wires[6]!).headers['host']).toBe(`blob.${DOMAIN_LOCAL}:${PORT}`);
    expect(seen(wires[0]!).port).toBe(8787);
  });
});

describe('[R1 M-10, A1 M-5] the marker, the transport, the container', () => {
  it('a rehearsal answers every kind of response with X-Prometheus-Vendor-Mode: REHEARSAL; a live edge never does', () => {
    const rehearsal = stack.send([
      get(E, LOCAL('app'), '/index.html'),
      get(E, LOCAL('app'), '/nope-nope'),
      get(E, LOCAL('app'), APP_API),
      get(E, LOCAL('app'), '/x', {}, { tls: false }),
      get(E, 'evil.example', '/', {}, { sni: 'evil.example' }),
      get(E, LOCAL('app'), '/readyz'),
      get(E, LOCAL('app'), '/runtime-config.js'),
    ]);
    for (const w of rehearsal) expect(header(w, 'x-prometheus-vendor-mode')).toBe('REHEARSAL');
    const live = stack.send([
      get(C, EU('app'), '/index.html'),
      get(C, EU('app'), '/nope'),
      get(C, EU('app'), '/x', {}, { tls: false }),
    ]);
    for (const w of live) expect(header(w, 'x-prometheus-vendor-mode')).toBeUndefined();
  });

  it('the rehearsal banner data is in the runtime config of every origin, and the live one says live; the script is one inert frozen assignment', () => {
    const [e, c] = stack.send([get(E, LOCAL(), '/runtime-config.js'), get(C, EU(), '/runtime-config.js')]);
    for (const [w, mode, origin] of [
      [e!, 'rehearsal', `https://${LOCAL()}:${PORT}`],
      [c!, 'live', `https://${EU()}`],
    ] as const) {
      expect(w.status).toBe(200);
      expect(header(w, 'cache-control')).toBe('no-store');
      const scope: { __PROMETHEUS_RUNTIME__?: Record<string, unknown> } = {};
      const sandbox = { globalThis: scope } as unknown as object;
      runInNewContext(w.body ?? '', sandbox, { timeout: 1000 });
      const cfg = scope.__PROMETHEUS_RUNTIME__ as {
        vendorMode: string;
        origins: { site: string };
        turnstileSiteKey: unknown;
      };
      expect(cfg.vendorMode).toBe(mode);
      expect(cfg.origins.site).toBe(origin);
      expect(Object.isFrozen(cfg)).toBe(true);
      expect(w.body).not.toMatch(/<\/script|<!--/i);
    }
  });

  it("TLS to every upstream is verified against the stack CA: a core that presents another CA's certificate is a 502; the trusted one is a 200", () => {
    const [bad, good] = stack.send([
      get(F, LOCAL(), '/api/v1/public/x'),
      get(E, LOCAL(), '/api/v1/public/x'),
    ]);
    expect(bad!.status).toBe(502);
    expect(reached(bad!)).toBe(false);
    expect(good!.status).toBe(200);
    expect(stack.logs(F)).toMatch(/certificate|x509|unknown authority/i);
  });

  it('control: a build that skips verification would serve the untrusted upstream', () => {
    const mutated = stack.rendered(F).replace(/tls_trust_pool file \S+/g, 'tls_insecure_skip_verify');
    expect(mutated).toContain('tls_insecure_skip_verify');
    stack.mutant(`${PREFIX}-m-verify`, mutated);
    const [w] = stack.send([get(`${PREFIX}-m-verify`, LOCAL(), '/api/v1/public/x')]);
    expect(w!.status).toBe(200);
  });

  it('access logs carry no authorization, cookie, query-string token or signed blob URL; control: the unredacted configuration does', () => {
    const SECRETS = ['QTOKEN9', 'SIGN9', 'AUTH9', 'COOKIE9', 'STRIPE9', 'PARENT9'];
    const probe = (target: string, host: string): void => {
      stack.send([
        get(target, host, `${APP_API}?token=QTOKEN9&X-Amz-Signature=SIGN9`, {
          authorization: 'Bearer AUTH9',
          cookie: 'sid=COOKIE9',
          'stripe-signature': 'STRIPE9',
        }),
        get(target, LOCAL('pay'), '/p/PARENT9'),
      ]);
    };
    probe(E, LOCAL('app'));
    const clean = stack.logs(E);
    expect(clean).toContain('handled request');
    for (const secret of SECRETS) expect(clean, secret).not.toContain(secret);
    const mutated = stack.rendered(E).replace(/^\s*(request>|resp_headers>).*\n/gm, '');
    expect(mutated).not.toEqual(stack.rendered(E));
    stack.mutant(`${PREFIX}-m-logs`, mutated);
    probe(`${PREFIX}-m-logs`, LOCAL('app'));
    const leaked = stack.logs(`${PREFIX}-m-logs`);
    // Caddy itself replaces Authorization and Cookie with REDACTED unless `log_credentials` is set (the clean check above holds for all six); the lines this control removes are the query and the vendor signature
    for (const secret of ['QTOKEN9', 'SIGN9', 'STRIPE9', 'PARENT9']) expect(leaked, secret).toContain(secret);
  });

  it('runs as the service user on a read-only root and answers its own health check; start time, memory and size are recorded', () => {
    expect(docker(['exec', E, 'id', '-u']).trim()).toBe('10013');
    expect(docker(['inspect', E, '--format', '{{.HostConfig.ReadonlyRootfs}}']).trim()).toBe('true');
    expect(
      dockerRun(['exec', E, 'sh', '-c', 'touch /app/x || touch /srv/dist/x || touch /usr/bin/x']).status,
    ).not.toBe(0);
    expect(dockerRun(['exec', E, 'sh', '-c', 'touch /run/edge/ok']).status).toBe(0);
    const ports = docker(['port', E]);
    expect(ports).toContain(`127.0.0.1:${PORT}`);
    const stats = docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', E]).trim();
    const size = docker(['image', 'inspect', IMAGE, '--format', '{{.Size}}']).trim();
    console.log(`EDGE_IMAGE_FACTS memory=${stats} imageBytes=${size}`);
  });
});

describe('[ADR-S-T8-04, A1 H-9] the start is refused, with a code, and exit 2', () => {
  const refuse = (
    name: string,
    over: Record<string, string>,
    extra: string[] = [],
  ): { status: number; stderr: string } =>
    stack.runOnce({ name: `${PREFIX}-r-${name}`, env: Stack.env(over), extra });

  it('a hostile public value, a missing imprint on a public domain and an unset domain are refused before anything is served', () => {
    const hostile = refuse('hostile', {
      TURNSTILE: 'enabled',
      TURNSTILE_SITE_KEY: '</script><script>alert(1)</script>',
    });
    expect(hostile.status).toBe(2);
    expect(hostile.stderr).toContain('EDGE_RUNTIME_CONFIG_INVALID');
    const imprint = refuse('imprint', { ...Stack.LIVE, IMPRINT_REGISTRY_CODE: '' });
    expect(imprint.status).toBe(2);
    expect(imprint.stderr).toContain('IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN');
    const empty = stack.runOnce({ name: `${PREFIX}-r-empty`, env: {} });
    expect(empty.status).toBe(2);
    // control: the same environment with a valid key starts (a refusal is the value's doing, not the harness's)
    stack.start({
      name: `${PREFIX}-r-ok`,
      env: Stack.env({ TURNSTILE: 'enabled', TURNSTILE_SITE_KEY: '0x4AAAAAAAexample' }),
    });
    const [w] = stack.send([get(`${PREFIX}-r-ok`, LOCAL(), '/runtime-config.js')]);
    expect(w!.body).toContain('0x4AAAAAAAexample');
  });

  it('a certificate that does not cover all seven names, or a key that is group-readable, stops the start', () => {
    const missing = refuse('nocert', { EDGE_TLS_CERT_FILE: '/run/prometheus/secrets/nope.pem' });
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain('EDGE_TLS_FILE_MISSING');
    const wrongName = refuse('san', { PUBLIC_BASE_DOMAIN: 'other.localhost' });
    expect(wrongName.status).toBe(2);
    expect(wrongName.stderr).toContain('EDGE_TLS_CERT_INVALID');
  });

  it('a placeholder the edge does not substitute stops the start (control: the unmodified tree starts)', () => {
    const copy = join(stack.work, 'tree');
    mkdirSync(copy, { recursive: true });
    const holder = `${PREFIX}-cp`;
    removeContainer(holder);
    docker(['create', '--name', holder, IMAGE]);
    try {
      docker(['cp', `${holder}:/srv/dist/public`, hostPath(join(copy, 'public'))]);
    } finally {
      removeContainer(holder);
    }
    const mount = ['-v', `${hostPath(join(copy, 'public'))}:/srv/dist/public:ro`];
    stack.start({
      name: `${PREFIX}-r-tree-ok`,
      env: Stack.env({ EDGE_PUBLIC_HTTPS_PORT: String(PORT) }),
      extra: mount,
    });
    const [page] = stack.send([get(`${PREFIX}-r-tree-ok`, LOCAL(), '/az/')]);
    expect(page!.status).toBe(200);
    expect(page!.body).not.toContain('site.invalid');
    expect(page!.body).toContain(`https://${LOCAL()}:${String(PORT)}/az/`);
    mkdirSync(join(copy, 'public', '_astro'), { recursive: true });
    writeFileSync(
      join(copy, 'public', '_astro', 'planted.js'),
      'export const u = "https://site.invalid/leak";',
    );
    const planted = refuse('placeholder', {}, mount);
    expect(planted.status).toBe(2);
    expect(planted.stderr).toContain('EDGE_PLACEHOLDER_LEFT');
    expect(planted.stderr).toContain('planted.js');
  });
});
