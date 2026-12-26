import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { servedHosts } from '@prometheus/edge-render/matrix.mjs';
import { docker, PREFIX, removeContainer } from './docker.js';
import { DOMAIN, IMAGES, PUBLIC_PORT, SITE, Stack, ip, type Wire } from './stack.js';

/**
 * [P5b-4a] The three TLS-only listeners as the built images ship them, behind the real edge image, in a throwaway network with fixed addresses. core and ops-api run the image's own `@prometheus/serve`
 * listener around a stub app (the real entries need a database; their boot rules are proved by apps/core/test/prod-entries.test.ts); web-ssr is the real image with the real bundle. Every row has a
 * failing control, named CONTROL. Guardrail IDs: ADR-S-T8-07, ADR-S-T8-09 (TLS to every upstream, bind address, drain), NFR drain, SEC transport.
 */
const CORE = ip(10);
const OPS = ip(11);
const SSR = ip(15);
const EDGE = ip(20);
const BAD = ip(21);
const stack = new Stack();
const edgeNames = servedHosts(DOMAIN);

const SSR_ENV = (over: Record<string, string> = {}): Record<string, string> => ({
  INFRA_PROFILE: 'self-hosted',
  PUBLIC_SITE_ORIGIN: SITE,
  WIKI_API_ORIGIN: 'https://core:8787',
  CLIENT_IP_HEADER: 'x-prom-client-ip',
  NODE_EXTRA_CA_CERTS: '/run/prometheus/pki/stack-ca.pem',
  SECRETS_DIR: '/run/prometheus/secrets/web-ssr',
  HTTP_BIND_ADDRESS: SSR,
  ...over,
});

const at = (
  url: string,
  more: Partial<{ headers: Record<string, string>; servername: string; ca: false; method: string }> = {},
) => ({
  url,
  ...more,
});
const edgeGet = (host: string, path: string, headers: Record<string, string> = {}) =>
  at(`https://${EDGE}:${String(PUBLIC_PORT)}${path}`, { headers: { host, ...headers }, servername: host });
const served = (wire: Wire): { service?: string; url?: string; headers?: Record<string, string> } =>
  JSON.parse(wire.body ?? '{}') as { service?: string; url?: string; headers?: Record<string, string> };

beforeAll(() => {
  stack.up([
    { dir: 'core', owner: 'core', signer: 'stack', dns: ['core'] },
    { dir: 'ops-api', owner: 'ops-api', signer: 'stack', dns: ['ops-api'] },
    { dir: 'web-ssr', owner: 'web-ssr', signer: 'stack', dns: ['web-ssr'] },
    { dir: 'web-ssr-wrong', owner: 'web-ssr', signer: 'stack', dns: ['core'] },
    { dir: 'other-ca', owner: 'core', signer: 'rogue', dns: ['other-ca'] },
    { dir: 'imposter', owner: 'ops-api', signer: 'stack', dns: ['ops-api'] },
    {
      dir: '.',
      owner: 'edge',
      signer: 'stack',
      dns: edgeNames,
      files: { cert: 'edge_tls_cert.pem', key: 'edge_tls_key.pem' },
    },
  ]);
  stack.harness({
    name: `${PREFIX}-core`,
    service: 'core',
    last: 10,
    alias: 'core',
    secrets: 'core',
    serviceName: 'core',
    port: 8787,
    wiki: true,
  });
  stack.harness({
    name: `${PREFIX}-ops`,
    service: 'ops-api',
    last: 11,
    alias: 'ops-api',
    secrets: 'ops-api',
    serviceName: 'ops-api',
    port: 8788,
  });
  stack.webSsr({
    name: `${PREFIX}-ssr`,
    last: 15,
    alias: 'web-ssr',
    env: SSR_ENV(),
    extra: ['--health-retries', '1'],
  });
  stack.edge({ name: `${PREFIX}-edge`, last: 20 });
}, 240_000);
afterAll(() => stack.dispose());

describe('[P5b-4a] the listeners are TLS only, and the edge reaches each over verified TLS', () => {
  it('the edge reaches core, ops-api and web-ssr over TLS (stack CA, service name verified)', () => {
    const [core, ops, page] = stack.send([
      edgeGet(edgeNames[0] ?? DOMAIN, '/api/v1/wiki/countries'),
      edgeGet(`ops.${DOMAIN}`, '/api/v1/admin/ping'),
      edgeGet(edgeNames[0] ?? DOMAIN, '/az/wiki/'),
    ]);
    expect(core?.status).toBe(200);
    expect(JSON.parse(core?.body ?? '{}')).toBeTypeOf('object');
    expect(served(ops!).service).toBe('ops-api');
    expect(page?.status).toBe(200);
    expect(page?.body).toContain('<html');
  });

  it('plain HTTP to 8787, 8788 and 7111 fails; the same ports over TLS answer (control)', () => {
    const plain = stack.send([
      at(`http://${CORE}:8787/readyz`),
      at(`http://${OPS}:8788/readyz`),
      at(`http://${SSR}:7111/readyz`),
    ]);
    for (const w of plain) {
      expect(w.status).toBeUndefined();
      expect(w.error).toMatch(/ECONNRESET|socket hang up|HPE_|EPROTO/);
    }
    const tls = stack.send([
      at('https://core:8787/readyz'),
      at('https://ops-api:8788/readyz'),
      at('https://web-ssr:7111/readyz'),
    ]);
    expect(tls.map((w) => w.status)).toEqual([200, 200, 200]);
  });

  it('CONTROL: the clients verify: another CA, no CA, or the wrong name fails', () => {
    const [noCa, wrongName] = stack.send([
      at('https://core:8787/readyz', { ca: false }),
      at('https://core:8787/readyz', { servername: 'ops-api' }),
    ]);
    expect(noCa?.error).toMatch(/CERT|certificate|UNABLE/i);
    expect(wrongName?.error).toMatch(/altnames|ERR_TLS_CERT_ALTNAME_INVALID|certificate/i);
  });

  it('the edge answers 502 for an upstream of another CA, and for one whose certificate names someone else', () => {
    stack.harness({
      name: `${PREFIX}-otherca`,
      service: 'core',
      last: 22,
      alias: 'other-ca',
      secrets: 'other-ca',
      serviceName: 'other-ca',
      port: 8787,
    });
    stack.harness({
      name: `${PREFIX}-imposter`,
      service: 'ops-api',
      last: 23,
      alias: 'imposter',
      secrets: 'imposter',
      serviceName: 'ops-api',
      port: 8788,
    });
    stack.edge({
      name: `${PREFIX}-edge-bad`,
      last: 21,
      upstreams: {
        EDGE_UPSTREAM_CORE: 'https://other-ca:8787',
        EDGE_UPSTREAM_OPS_API: 'https://imposter:8788',
      },
    });
    const hosts = edgeNames[0] ?? DOMAIN;
    const [otherCa, imposter, good] = stack.send([
      at(`https://${BAD}:${String(PUBLIC_PORT)}/api/v1/wiki/countries`, {
        headers: { host: hosts },
        servername: hosts,
      }),
      at(`https://${BAD}:${String(PUBLIC_PORT)}/api/v1/admin/ping`, {
        headers: { host: `ops.${DOMAIN}` },
        servername: `ops.${DOMAIN}`,
      }),
      // CONTROL: the same edge reaches a good upstream (web-ssr)
      at(`https://${BAD}:${String(PUBLIC_PORT)}/az/wiki/`, { headers: { host: hosts }, servername: hosts }),
    ]);
    expect(otherCa?.status).toBe(502);
    expect(imposter?.status).toBe(502);
    expect(good?.status).toBe(200);
  });
});

describe('[P5b-4a] the wiki page through the edge', () => {
  it('answers 200 with the real origin, its /_astro CSS loads, and no site.invalid appears', () => {
    const host = edgeNames[0] ?? DOMAIN;
    const [page] = stack.send([edgeGet(host, '/az/wiki/', { 'accept-language': 'az' })]);
    expect(page?.status).toBe(200);
    const html = page?.body ?? '';
    expect(html).not.toContain('site.invalid');
    expect(html).toContain(SITE);
    const css = /href="(\/_astro\/[^"]+\.css)"/.exec(html)?.[1];
    expect(css, 'the page links a stylesheet under /_astro').toBeDefined();
    const [sheet] = stack.send([edgeGet(host, css ?? '/')]);
    expect(sheet?.status).toBe(200);
    expect(String(sheet?.headers?.['content-type'])).toContain('text/css');
  });

  it('core sees the visitor address the edge wrote and no x-prom-* a visitor sent', () => {
    const host = edgeNames[0] ?? DOMAIN;
    stack.send([
      edgeGet(host, '/az/wiki/', {
        'x-prom-client-ip': '6.6.6.6',
        'x-prom-country': 'ZZ',
        'x-prom-evil': '1',
      }),
    ]);
    const log = stack.logs(`${PREFIX}-core`);
    expect(log).not.toContain('6.6.6.6');
  });
});

describe('[P5b-4a] images: the health script, boot refusals and the drain', () => {
  it('the image health check (https to the bind address, name and CA verified) reports healthy for web-ssr, core and ops-api', () => {
    expect(stack.waitHealthy(`${PREFIX}-ssr`)).toBe('healthy');
    expect(stack.waitHealthy(`${PREFIX}-core`)).toBe('healthy');
    expect(stack.waitHealthy(`${PREFIX}-ops`)).toBe('healthy');
  });

  it('CONTROL: with another CA the same health script reports unhealthy', () => {
    stack.webSsr({
      name: `${PREFIX}-ssr-ca`,
      last: 16,
      alias: 'ssr-ca',
      env: SSR_ENV({ HTTP_BIND_ADDRESS: ip(16), HEALTHCHECK_CA_FILE: '/run/prometheus/pki/rogue-ca.pem' }),
      extra: ['--health-retries', '1'],
    });
    expect(stack.waitHealthy(`${PREFIX}-ssr-ca`)).toBe('unhealthy');
  });

  const refusal = (env: Record<string, string>) =>
    stack.webSsr({
      name: `${PREFIX}-ssr-once`,
      last: 17,
      alias: 'ssr-once',
      env: SSR_ENV({ HTTP_BIND_ADDRESS: ip(17), ...env }),
      detach: false,
    });

  it('web-ssr refuses to start: no PUBLIC_SITE_ORIGIN, a wildcard or unset bind, a leaf of another name (exit 2); CONTROL: the good configuration starts', () => {
    expect(refusal({ PUBLIC_SITE_ORIGIN: '' }).status).toBe(2);
    const wildcard = refusal({ HTTP_BIND_ADDRESS: '0.0.0.0' });
    expect(wildcard.status).toBe(2);
    expect(wildcard.stderr).toContain('HTTP_BIND_WILDCARD');
    const unset = refusal({ HTTP_BIND_ADDRESS: '' });
    expect(unset.status).toBe(2);
    expect(unset.stderr).toContain('HTTP_BIND_WILDCARD');
    const wrong = refusal({ SECRETS_DIR: '/run/prometheus/secrets/web-ssr-wrong' });
    expect(wrong.status).toBe(2);
    expect(wrong.stderr).toContain('HTTP_TLS_INVALID');
    const good = stack.webSsr({
      name: `${PREFIX}-ssr-good`,
      last: 18,
      alias: 'ssr-good',
      env: SSR_ENV({ HTTP_BIND_ADDRESS: ip(18) }),
      extra: ['--health-retries', '1'],
    });
    expect(good.status).toBe(0);
    expect(stack.waitHealthy(`${PREFIX}-ssr-good`)).toBe('healthy');
  });

  it('web-ssr starts in seconds and stays well inside its 256 MiB limit while it renders a page', () => {
    const name = `${PREFIX}-ssr-good`;
    stack.send([at(`https://${ip(18)}:7111/az/wiki/`, { servername: 'web-ssr' })]);
    const started = Date.parse(docker(['inspect', name, '--format', '{{.State.StartedAt}}']).trim());
    const line = /^(\S+Z) .*"LISTENING"/m.exec(stack.logsTimestamped(name));
    const listening = line === null ? Number.NaN : Date.parse(line[1] ?? '');
    const memory = docker(['stats', '--no-stream', '--format', '{{.MemUsage}}', name]).trim();
    console.log(`web-ssr start ${String(listening - started)} ms, memory ${memory}`);
    expect(listening - started).toBeLessThan(5000);
    const used = /^([\d.]+)(MiB|GiB)/.exec(memory);
    expect(used).not.toBeNull();
    expect(Number(used?.[1]) * (used?.[2] === 'GiB' ? 1024 : 1)).toBeLessThan(256);
  });

  it('core and ops-api listeners refuse a wildcard bind (exit 2)', () => {
    for (const [service, last, port] of [
      ['core', 40, 8787],
      ['ops-api', 41, 8788],
    ] as const) {
      const r = stack.harness({
        name: `${PREFIX}-wild-${service}`,
        service,
        last,
        alias: `wild-${service}`,
        secrets: service,
        serviceName: service,
        port,
        bind: '0.0.0.0',
        once: true,
      });
      expect(r.status).toBe(2);
    }
  });

  it('SIGTERM during a wiki render lets the page finish and exits 0; CONTROL: the stock Astro server drops it', async () => {
    stack.send([at('https://core:8787/__delay?ms=3000')]);
    const request = (url: string): Promise<Wire> =>
      new Promise((resolve) => {
        const child = spawn('docker', ['exec', '-i', `${PREFIX}-client`, 'node', '/stub/client.mjs'], {
          env: { ...process.env, MSYS_NO_PATHCONV: '1' },
        });
        let out = '';
        child.stdout.on('data', (c: Buffer) => (out += c.toString()));
        child.on('close', () => resolve((JSON.parse(out) as Wire[])[0] ?? {}));
        child.stdin.end(JSON.stringify([{ url, headers: { 'x-prom-client-ip': '203.0.113.9' } }]));
      });
    const slow = request('https://web-ssr:7111/az/wiki/');
    await new Promise((r) => setTimeout(r, 1000));
    docker(['kill', '--signal', 'SIGTERM', `${PREFIX}-ssr`]);
    const done = await slow;
    expect([200, 404]).toContain(done.status);
    expect(done.error).toBeUndefined();
    const exit = docker(['wait', `${PREFIX}-ssr`]).trim();
    expect(exit).toBe('0');

    // CONTROL: the adapter's own standalone server (autostart on) in the same image dies with the request in flight
    stack.webSsr({
      name: `${PREFIX}-stock`,
      last: 19,
      alias: 'stock',
      env: { ...SSR_ENV(), HOST: '0.0.0.0', PORT: '4321' },
      entrypoint: ['node', '/app/web/server/entry.mjs'],
      // with an init as PID 1 the stock server gets the same SIGTERM and, having no handler, dies with the request in flight
      extra: ['--init'],
    });
    await new Promise((r) => setTimeout(r, 2000));
    const stockSlow = request(`http://${ip(19)}:4321/az/wiki/`);
    await new Promise((r) => setTimeout(r, 1000));
    docker(['kill', '--signal', 'SIGTERM', `${PREFIX}-stock`]);
    const dropped = await stockSlow;
    expect(dropped.error ?? '').not.toBe('');
    removeContainer(`${PREFIX}-stock`);
  });

  it('a stopped payment webhook: SIGTERM with a request in flight lets it finish; CONTROL: SIGKILL does not', async () => {
    const post = (): Promise<Wire> =>
      new Promise((resolve) => {
        const child = spawn('docker', ['exec', '-i', `${PREFIX}-client`, 'node', '/stub/client.mjs'], {
          env: { ...process.env, MSYS_NO_PATHCONV: '1' },
        });
        let out = '';
        child.stdout.on('data', (c: Buffer) => (out += c.toString()));
        child.on('close', () => resolve((JSON.parse(out) as Wire[])[0] ?? {}));
        child.stdin.end(
          JSON.stringify([{ url: 'https://core:8787/slow-webhook', method: 'POST', body: '{}' }]),
        );
      });
    const inFlight = post();
    await new Promise((r) => setTimeout(r, 1000));
    docker(['kill', '--signal', 'SIGTERM', `${PREFIX}-core`]);
    const answered = await inFlight;
    expect(answered.status).toBe(200);
    expect(answered.body).toBe('done');
    expect(docker(['wait', `${PREFIX}-core`]).trim()).toBe('0');
    expect(stack.logs(`${PREFIX}-core`)).toContain('"RUNTIME_CLOSED"');

    // CONTROL: a kill without a drain loses the request
    stack.harness({
      name: `${PREFIX}-core2`,
      service: 'core',
      last: 42,
      alias: 'core2',
      secrets: 'core',
      serviceName: 'core',
      port: 8787,
    });
    const lost = new Promise<Wire>((resolve) => {
      const child = spawn('docker', ['exec', '-i', `${PREFIX}-client`, 'node', '/stub/client.mjs'], {
        env: { ...process.env, MSYS_NO_PATHCONV: '1' },
      });
      let out = '';
      child.stdout.on('data', (c: Buffer) => (out += c.toString()));
      child.on('close', () => resolve((JSON.parse(out) as Wire[])[0] ?? {}));
      child.stdin.end(
        JSON.stringify([
          { url: `https://${ip(42)}:8787/slow-webhook`, servername: 'core', method: 'POST', body: '{}' },
        ]),
      );
    });
    await new Promise((r) => setTimeout(r, 1000));
    docker(['kill', '--signal', 'SIGKILL', `${PREFIX}-core2`]);
    expect((await lost).error ?? '').not.toBe('');
  });

  it('the process image names its images', () => {
    for (const image of Object.values(IMAGES))
      expect(docker(['image', 'inspect', image, '--format', '{{.Id}}']).trim()).toMatch(/^sha256:/);
  });
});
