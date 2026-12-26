import { chromium, type Browser, type ConsoleMessage, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hostNetworkSettled } from '../support/host-network.js';
import { PREFIX } from './docker.js';
import { DOMAIN_LOCAL, Stack } from './stack.js';

/**
 * One page of each web origin in a real headless Chromium, through the real edge image: no CSP violation, no page error, and the policy actually blocks a script without a hash.
 * Guardrail IDs: ADR-S-T8-04 (runtime config, CSP hash pass), ADR-S-T7 (CSP per origin).
 */
const PORT = 28443;
const E = `${PREFIX}-edge-e`;
const stack = new Stack();
let browser: Browser;
const origin = (host: string): string =>
  `https://${host === '' ? DOMAIN_LOCAL : `${host}.${DOMAIN_LOCAL}`}:${String(PORT)}`;

interface Seen {
  console: string[];
  pageErrors: string[];
  csp: string[];
}
async function open(url: string): Promise<{ page: Page; seen: Seen }> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const seen: Seen = { console: [], pageErrors: [], csp: [] };
  await page.exposeFunction('__reportCsp', (line: string) => seen.csp.push(line));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      void (window as unknown as { __reportCsp: (s: string) => void }).__reportCsp(
        `${e.violatedDirective} ${e.blockedURI} ${e.sample}`,
      );
    });
  });
  page.on('console', (m: ConsoleMessage) => {
    if (m.type() === 'error' || m.type() === 'warning')
      seen.console.push(`${m.type()}: ${m.text()} @ ${m.location().url}`);
  });
  page.on('pageerror', (e) => seen.pageErrors.push(e.message));
  await page.goto(url, { waitUntil: 'networkidle' });
  return { page, seen };
}

beforeAll(async () => {
  stack.up();
  stack.start({ name: E, env: Stack.env({ EDGE_PUBLIC_HTTPS_PORT: String(PORT) }), publish: PORT });
  await hostNetworkSettled();
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  stack.dispose();
});

describe('[ADR-S-T8-04] a page of each origin loads without a CSP violation or page error', () => {
  for (const [name, url] of [
    ['apex /az/', `${origin('')}/az/`],
    ['apex /en/', `${origin('')}/en/`],
    ['app.', `${origin('app')}/`],
    ['ops.', `${origin('ops')}/`],
    ['pay. /p/<token>', `${origin('pay')}/p/PROBETOKEN`],
  ] as const)
    it(
      name,
      async () => {
        const { page, seen } = await open(url);
        const cfg = await page.evaluate(() =>
          JSON.stringify((globalThis as { __PROMETHEUS_RUNTIME__?: unknown }).__PROMETHEUS_RUNTIME__ ?? null),
        );
        console.log(
          `BROWSER ${name} console=${JSON.stringify(seen.console)} pageErrors=${JSON.stringify(seen.pageErrors)} csp=${JSON.stringify(seen.csp)} runtime=${cfg.slice(0, 80)}`,
        );
        expect(seen.csp).toEqual([]);
        expect(seen.pageErrors).toEqual([]);
        expect(JSON.parse(cfg)).toMatchObject({ vendorMode: 'rehearsal' });
        await page.context().close();
      },
      60_000,
    );
});

describe('[ADR-S-T8-04] the policy blocks a script that has no hash; control: without the policy it runs', () => {
  it('on the real apex page: an injected inline script does not run and is reported; one that is byte-identical to a pinned block does not violate', async () => {
    const { page, seen } = await open(`${origin('')}/az/`);
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.textContent = 'window.__pwned = 1';
      document.body.appendChild(s);
    });
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    expect(seen.csp.some((l) => l.startsWith('script-src'))).toBe(true);
    await page.context().close();

    // a page that ships an inline block (pinned by hash): the same bytes injected again are allowed, the changed bytes are not
    const second = await open(`${origin('')}/az/unsubscribe/`);
    const pinned = await second.page.evaluate(
      () =>
        Array.from(document.scripts).find(
          (s) => s.src === '' && s.type !== 'application/ld+json' && s.textContent !== '',
        )?.textContent ?? null,
    );
    expect(pinned).not.toBeNull();
    expect(second.seen.csp).toEqual([]);
    const inject = (body: string): Promise<void> =>
      second.page.evaluate((text) => {
        const s = document.createElement('script');
        s.textContent = text;
        document.body.appendChild(s);
      }, body);
    await inject(pinned ?? '');
    await second.page.waitForTimeout(200);
    expect(second.seen.csp).toEqual([]);
    await inject(`${pinned ?? ''};/* changed */`);
    await second.page.waitForTimeout(200);
    expect(second.seen.csp.some((l) => l.startsWith('script-src'))).toBe(true);
    await second.page.context().close();
  }, 60_000);

  it('the same probe page served WITHOUT the policy header runs the script (the check can fail); with it, it does not', async () => {
    const text = stack.rendered(E);
    const probe = [
      '\t\thandle /csp-probe {',
      '\t\t\theader Content-Type text/html',
      '\t\t\trespond `<!doctype html><script>window.__pwned = 1</script><p>probe</p>` 200',
      '\t\t}',
      '',
    ].join('\n');
    const marker = '\t\t@unsafe expression';
    const apexAt = text.indexOf(`https://${DOMAIN_LOCAL}:8443 {`);
    const at = text.indexOf(marker, apexAt);
    expect(apexAt).toBeGreaterThan(-1);
    const withProbe = text.slice(0, at) + probe + text.slice(at);
    const withoutPolicy = withProbe.replaceAll(/^\s*>Content-Security-Policy .*\n/gm, '');
    expect(withoutPolicy).not.toEqual(withProbe);
    stack.mutant(`${PREFIX}-m-csp-on`, withProbe, 28444);
    stack.mutant(`${PREFIX}-m-csp-off`, withoutPolicy, 28445);
    await hostNetworkSettled(); // two more containers, with the browser already running
    const run = async (port: number): Promise<number | undefined> => {
      const { page } = await open(`https://${DOMAIN_LOCAL}:${String(port)}/csp-probe`);
      const result = await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned);
      await page.context().close();
      return result;
    };
    expect(await run(28444)).toBeUndefined();
    expect(await run(28445)).toBe(1);
  }, 90_000);
});
