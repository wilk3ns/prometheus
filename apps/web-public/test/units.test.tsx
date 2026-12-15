import { render } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inline, safeHttpsHref } from '../src/content/inline.js';
import { carryTokenAcrossLanguageLinks, takeFragmentToken } from '../src/islands/fragment-token.js';
import { alternates, appHref, localePath } from '../src/routing.js';
import { watchEngagement } from '../src/scripts/engagement.js';

describe('inline Markdown of verbatim lines', () => {
  it('renders strong, em, mono and https links as elements, never as HTML', () => {
    const { container } = render(
      <p>{inline('**0% komissiya** — `2,500 AZN` *Studienkolleg* `https://komisjon.ee` <img src=x>')}</p>,
    );
    expect(container.querySelector('strong')?.textContent).toBe('0% komissiya');
    expect(container.querySelector('em')?.textContent).toBe('Studienkolleg');
    expect(container.querySelector('span[data-mono]')?.textContent).toBe('2,500 AZN');
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://komisjon.ee/');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x>');
  });

  it('nests a code span inside bold, as marketing/04 §1.4 writes it', () => {
    const { container } = render(<p>{inline('**avg €249 · `≈ 468 AZN`, VAT**')}</p>);
    expect(container.querySelector('strong span[data-mono]')?.textContent).toBe('≈ 468 AZN');
  });

  it('refuses non-https hrefs', () => {
    expect(safeHttpsHref('javascript:alert(1)')).toBeNull();
    expect(safeHttpsHref('http://ttja.ee')).toBeNull();
  });
});

describe('routing', () => {
  it('builds locale paths, absolute hreflang alternates and x-default = az', () => {
    expect(localePath('ru', 'imprint')).toBe('/ru/legal/imprint/');
    expect(alternates(new URL('https://prometheusedu.eu'), 'terms')).toEqual([
      { hreflang: 'az', href: 'https://prometheusedu.eu/az/terms/' },
      { hreflang: 'ru', href: 'https://prometheusedu.eu/ru/terms/' },
      { hreflang: 'en', href: 'https://prometheusedu.eu/en/terms/' },
      { hreflang: 'x-default', href: 'https://prometheusedu.eu/az/terms/' },
    ]);
  });

  it('links into the app origin with the locale', () => {
    expect(appHref('https://app.prometheusedu.eu', 'az', 'chat')).toBe(
      'https://app.prometheusedu.eu/start?lang=az&intake=chat',
    );
    expect(appHref('https://app.prometheusedu.eu', 'en', 'signIn')).toBe(
      'https://app.prometheusedu.eu/sign-in?lang=en',
    );
  });
});

describe('fragment token', () => {
  const at = (hash: string) => {
    const replaceState = vi.fn();
    return {
      loc: { hash, pathname: '/en/reminders/mute/', search: '' },
      hist: { replaceState, state: null },
      replaceState,
    };
  };

  it('reads the token once and scrubs the fragment from the address bar', () => {
    const { loc, hist, replaceState } = at('#m=eyJhIjoiMSJ9.c2ln');
    expect(takeFragmentToken('m', loc, hist)).toEqual({ kind: 'token', token: 'eyJhIjoiMSJ9.c2ln' });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/en/reminders/mute/');
  });

  it('reports a missing or malformed token without keeping it', () => {
    expect(takeFragmentToken('m', at('').loc, at('').hist)).toEqual({ kind: 'missing' });
    const other = at('#u=abc.def');
    expect(takeFragmentToken('m', other.loc, other.hist)).toEqual({ kind: 'missing' });
    expect(other.replaceState).toHaveBeenCalled();
    for (const bad of ['#m=../x', '#m=abc', `#m=${'a'.repeat(250)}.${'b'.repeat(10)}`, '#m=a.b.c'])
      expect(takeFragmentToken('m', at(bad).loc, at(bad).hist)).toEqual({ kind: 'invalid' });
  });
});

describe('landing_engaged_10s (docs/12 AET)', () => {
  let clock = 0;
  let visible = true;
  const doc = {
    get visibilityState() {
      return visible ? 'visible' : 'hidden';
    },
    addEventListener: document.addEventListener.bind(document),
    removeEventListener: document.removeEventListener.bind(document),
  } as unknown as Document;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    visible = true;
  });
  afterEach(() => vi.useRealTimers());

  const run = (ms: number) => {
    for (let i = 0; i < ms / 1000; i += 1) {
      clock += 1000;
      vi.advanceTimersByTime(1000);
    }
  };
  const start = () => {
    const onEngaged = vi.fn();
    const stop = watchEngagement({ onEngaged, now: () => clock, doc });
    return { onEngaged, stop };
  };

  const interact = (type = 'pointerdown') => window.dispatchEvent(new Event(type));

  it('failing control (R3a MED-7): a zero-interaction visit never fires, however long the tab stays visible', () => {
    const { onEngaged } = start();
    run(120_000);
    expect(onEngaged).not.toHaveBeenCalled();
  });

  it('time counts only from the first real interaction', () => {
    const { onEngaged } = start();
    run(30_000);
    interact('scroll');
    run(9000);
    expect(onEngaged).not.toHaveBeenCalled();
    run(1000);
    expect(onEngaged).toHaveBeenCalledTimes(1);
  });

  it('R3a NIT: the time before the first interaction inside the running tick is not credited (failing control)', () => {
    const { onEngaged } = start();
    clock = 900;
    interact();
    clock = 1000;
    vi.advanceTimersByTime(1000); // the first tick credits 100 ms (interaction -> tick), never the 900 ms before it
    run(9000);
    expect(onEngaged).not.toHaveBeenCalled();
    run(1000);
    expect(onEngaged).toHaveBeenCalledTimes(1);
  });

  it('fires once after 10 s of visible, active dwell', () => {
    const { onEngaged } = start();
    interact();
    run(9000);
    expect(onEngaged).not.toHaveBeenCalled();
    run(1000);
    expect(onEngaged).toHaveBeenCalledTimes(1);
    run(30_000);
    expect(onEngaged).toHaveBeenCalledTimes(1);
  });

  it('does not count hidden time', () => {
    const { onEngaged } = start();
    interact();
    run(5000);
    visible = false;
    run(60_000);
    expect(onEngaged).not.toHaveBeenCalled();
    visible = true;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pointerdown'));
    run(5000);
    expect(onEngaged).toHaveBeenCalledTimes(1);
  });

  it('an idle reader stops accruing: with a 20 s threshold only 15 s count until they interact', () => {
    const onEngaged = vi.fn();
    watchEngagement({ onEngaged, now: () => clock, doc, thresholdMs: 20_000 });
    interact('keydown');
    run(60_000);
    expect(onEngaged).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('keydown'));
    run(5000);
    expect(onEngaged).toHaveBeenCalledTimes(1);
  });

  it('stop() removes the timer and the listeners', () => {
    const { onEngaged, stop } = start();
    interact();
    stop();
    run(20_000);
    expect(onEngaged).not.toHaveBeenCalled();
  });
});

describe('mailbox views: the language switch keeps the action token (R3b N-5)', () => {
  it('carries the held token as the next fragment on same-origin language links only, and stops once it is spent', () => {
    for (const [id, hreflang, href] of [
      ['ru', 'ru', '/ru/unsubscribe/'],
      ['ext', 'en', 'https://evil.example/en/'],
      ['other', null, '/ru/terms/'],
    ] as const) {
      const a = document.createElement('a');
      a.id = id;
      a.href = href;
      a.setAttribute('href', href);
      if (hreflang !== null) a.hreflang = hreflang;
      a.textContent = id;
      document.body.append(a);
    }
    let token: string | null = 'eyJhIjoiMSJ9.c2ln';
    const detach = carryTokenAcrossLanguageLinks('u', () => token, document, location.origin);
    const click = (id: string): string => {
      const a = document.getElementById(id) as HTMLAnchorElement;
      a.addEventListener('click', (e) => e.preventDefault(), { once: true });
      a.click();
      return a.getAttribute('href') ?? '';
    };
    expect(new URL(click('ru')).hash).toBe('#u=eyJhIjoiMSJ9.c2ln');
    expect(new URL(click('ru')).search).toBe('');
    expect(click('ext')).toBe('https://evil.example/en/');
    expect(click('other')).toBe('/ru/terms/');
    token = null;
    document.getElementById('ru')?.setAttribute('href', '/ru/unsubscribe/');
    expect(click('ru')).toBe('/ru/unsubscribe/');
    detach();
  });

  it('puts the original href back after the navigation starts and on pagehide (R3b c2 NIT-D)', () => {
    vi.useFakeTimers();
    try {
      document.body.replaceChildren();
      const link = document.createElement('a');
      link.id = 'ru';
      link.hreflang = 'ru';
      link.setAttribute('href', '/ru/unsubscribe/');
      link.textContent = 'RU';
      document.body.append(link);
      const detach = carryTokenAcrossLanguageLinks('u', () => 'eyJhIjoiMSJ9.c2ln', document, location.origin);
      const a = document.getElementById('ru') as HTMLAnchorElement;
      a.addEventListener('click', (e) => e.preventDefault());
      a.click();
      // the navigation reads the carried token in the click's activation step
      expect(a.getAttribute('href')).toContain('#u=eyJhIjoiMSJ9.c2ln');
      vi.runAllTimers();
      expect(a.getAttribute('href')).toBe('/ru/unsubscribe/');
      a.click();
      expect(a.getAttribute('href')).toContain('#u=');
      dispatchEvent(new Event('pagehide'));
      expect(a.getAttribute('href')).toBe('/ru/unsubscribe/');
      detach();
    } finally {
      vi.useRealTimers();
    }
  });
});
