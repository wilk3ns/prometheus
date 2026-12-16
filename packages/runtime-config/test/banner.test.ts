// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import {
  REHEARSAL_BANNER_ATTR,
  REHEARSAL_NOTICE,
  mountRehearsalBanner,
  parseRuntimeConfig,
  type RuntimeConfig,
} from '../src/index.js';

const config = (vendorMode: 'live' | 'rehearsal'): RuntimeConfig =>
  parseRuntimeConfig({
    v: 1,
    domain: 'prometheusedu.localhost',
    origins: {
      site: 'https://prometheusedu.localhost',
      app: 'https://app.prometheusedu.localhost',
      pay: 'https://pay.prometheusedu.localhost',
      ops: 'https://ops.prometheusedu.localhost',
      blob: 'https://blob.prometheusedu.localhost',
    },
    vendorMode,
    googleClientId: null,
    appleClientId: null,
    turnstileSiteKey: vendorMode === 'live' ? 'site-key' : null,
    stripePublishableKey: null,
    voice: false,
    telegramBot: null,
  });

const banners = (): Element[] => [...document.querySelectorAll(`[${REHEARSAL_BANNER_ATTR}]`)];
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.lang = '';
});

describe('REHEARSAL banner', () => {
  it('renders nothing in live', () => {
    document.body.innerHTML = '<main>page</main>';
    mountRehearsalBanner(config('live'));
    expect(banners()).toEqual([]);
    expect(document.body.innerHTML).toBe('<main>page</main>');
  });

  it('is the first child of body, in flow, a labelled aside, once', () => {
    document.body.innerHTML = '<a href="#main">skip</a><main id="main">page</main>';
    document.documentElement.lang = 'ru';
    mountRehearsalBanner(config('rehearsal'));
    mountRehearsalBanner(config('rehearsal'));
    const [banner, ...rest] = banners();
    expect(rest).toEqual([]);
    expect(banner).toBe(document.body.firstElementChild);
    expect(banner?.tagName).toBe('ASIDE');
    expect(banner?.getAttribute('aria-label')).toBe('REHEARSAL');
    expect(banner?.getAttribute('style')).not.toMatch(/position:\s*(fixed|absolute|sticky)/);
    expect(banner?.textContent).toBe(`REHEARSAL ${REHEARSAL_NOTICE.ru}`);
    expect(banner?.querySelector('strong')?.lang).toBe('en');
    // the page itself is untouched
    expect(document.querySelector('main')?.textContent).toBe('page');
  });

  it('follows html[lang] as the app switches language, and can be removed', async () => {
    document.documentElement.lang = 'az';
    const remove = mountRehearsalBanner(config('rehearsal'));
    expect(banners()[0]?.querySelector('span')?.textContent).toBe(REHEARSAL_NOTICE.az);
    document.documentElement.lang = 'en-GB';
    await tick();
    expect(banners()[0]?.querySelector('span')?.textContent).toBe(REHEARSAL_NOTICE.en);
    expect(banners()[0]?.querySelector('span')?.lang).toBe('en');
    remove();
    expect(banners()).toEqual([]);
  });
});
