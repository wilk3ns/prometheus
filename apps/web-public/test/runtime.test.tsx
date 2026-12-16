import { installRuntimeConfig, TEST_RUNTIME_CONFIG } from './runtime';
import { REHEARSAL_BANNER_ATTR, SITE_PLACEHOLDER } from '@prometheus/runtime-config';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../src/config.js';
import { boot } from '../src/pay/boot.js';
import { PAY_UI } from '../src/pay/copy.js';
import { ssrOriginsFromEnv, substituteResponse } from '../src/ssr-origins.js';

// T8 P3 (ADR-S-T8-04): web-public under the runtime config. Pages carry the placeholder origin; pay. boots only with a valid config.

const clearBody = (): void => document.body.replaceChildren();

afterEach(() => {
  clearBody();
  installRuntimeConfig();
  vi.restoreAllMocks();
});

describe('placeholder origins', () => {
  it('the build writes the package placeholder (astro.config.mjs site, the CTA origin); no build reads a site origin from env', () => {
    const astroConfig = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'astro.config.mjs'),
      'utf8',
    );
    expect(astroConfig).toContain(`const SITE_PLACEHOLDER = '${SITE_PLACEHOLDER.site}';`);
    expect(astroConfig).toMatch(/site: SITE_PLACEHOLDER,/);
    expect(astroConfig).not.toMatch(/PUBLIC_(SITE|APP)_ORIGIN|PUBLIC_STRIPE_PUBLISHABLE_KEY/);
    expect(APP_ORIGIN).toBe(SITE_PLACEHOLDER.app);
  });
});

describe('SSR wiki substitution (src/ssr-origins.ts)', () => {
  const page = (type = 'text/html') =>
    new Response(
      `<link rel="canonical" href="${SITE_PLACEHOLDER.site}/az/wiki/"><a href="${SITE_PLACEHOLDER.app}/start">`,
      {
        status: 200,
        headers: { 'Content-Type': type, 'Content-Length': '1', 'X-Kept': 'yes' },
      },
    );

  it('rewrites a server-rendered page from PUBLIC_SITE_ORIGIN, keeping status and headers', async () => {
    const origins = ssrOriginsFromEnv({ PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu' });
    const out = await substituteResponse(page(), origins, () => undefined);
    expect(out.status).toBe(200);
    expect(out.headers.get('x-kept')).toBe('yes');
    expect(out.headers.get('content-length')).toBeNull();
    const body = await out.text();
    expect(body).toBe(
      '<link rel="canonical" href="https://prometheusedu.eu/az/wiki/"><a href="https://app.prometheusedu.eu/start">',
    );
  });

  it('no (or no valid) PUBLIC_SITE_ORIGIN: a 503 for every text page, told once to the log, never the placeholder', async () => {
    for (const env of [
      undefined,
      {},
      { PUBLIC_SITE_ORIGIN: '' },
      { PUBLIC_SITE_ORIGIN: 'https://prometheusedu.eu/' },
    ]) {
      const log = vi.fn();
      const out = await substituteResponse(page(), ssrOriginsFromEnv(env), log);
      expect(out.status).toBe(503);
      expect(await out.text()).not.toContain('site.invalid');
      expect(log).toHaveBeenCalledOnce();
    }
  });

  it('a binary or JSON response passes through untouched', async () => {
    const json = page('application/json');
    expect(await substituteResponse(json, null, () => undefined)).toBe(json);
  });
});

describe('pay. boot under the runtime config', () => {
  /** The prerendered shell's skeleton: #pay-root > main#payMain > the loading section. */
  const shell = (): void => {
    const root = document.createElement('div');
    root.id = 'pay-root';
    const main = document.createElement('main');
    main.id = 'payMain';
    const loading = document.createElement('section');
    loading.setAttribute('aria-busy', 'true');
    loading.textContent = 'loading';
    main.append(loading);
    root.append(main);
    document.body.append(root);
  };

  it('missing config: the static shell stays, its main shows the transport-failure card, and no request is made', () => {
    installRuntimeConfig(null);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB']);
    shell();
    boot({ kind: 'missing' });
    const main = document.getElementById('payMain');
    expect(main?.querySelector('[aria-busy]')).toBeNull();
    expect(main?.querySelector('[role="alert"]')).not.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(document.querySelector(`[${REHEARSAL_BANNER_ATTR}]`)).toBeNull();
  });

  it('invalid config (live without a Turnstile key) is the same failure', () => {
    installRuntimeConfig({ turnstileSiteKey: null });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    shell();
    boot({ kind: 'missing' });
    expect(document.getElementById('payMain')?.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('a valid config boots the app (the missing-link card), with the REHEARSAL banner only in rehearsal', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en']);
    shell();
    boot({ kind: 'missing' });
    expect(document.body.textContent).toContain(PAY_UI.en.missingTitle);
    expect(document.querySelector(`[${REHEARSAL_BANNER_ATTR}]`)).toBeNull();
    clearBody();
    installRuntimeConfig({ ...TEST_RUNTIME_CONFIG, vendorMode: 'rehearsal', turnstileSiteKey: null });
    shell();
    boot({ kind: 'missing' });
    expect(document.body.firstElementChild?.hasAttribute(REHEARSAL_BANNER_ATTR)).toBe(true);
  });
});
