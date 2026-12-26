// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VendorStepError } from '../src/adapters/types';

// R4a c3 M-11: a vendor step owns its own DOM node inside the shared vendor host and is ABORTED by Cancel (timer cleared, node removed,
// `cancelled` at once). The stubs below behave like the real SDKs where it matters: they render into the element they are given and
// a pending step never answers. Failing controls: the pre-fix behaviour (render into the host itself, cleanup by `replaceChildren`)
// is re-run through the same assertions and must fail them.

const { prodVendors, VENDOR_STEP_MS } = await import('../src/adapters/prod/vendors');

/** The actions Turnstile widgets were rendered for: the API refuses a token of another action. */
const rendered: string[] = [];

function stubSdks(): void {
  // the SDK scripts "load" at once (no network in a unit test)
  vi.spyOn(document.head, 'append').mockImplementation((...nodes: (Node | string)[]) => {
    for (const node of nodes)
      if (node instanceof HTMLScriptElement) queueMicrotask(() => node.dispatchEvent(new Event('load')));
  });
  Object.assign(globalThis, {
    google: {
      accounts: {
        id: {
          initialize: () => undefined,
          renderButton: (parent: HTMLElement) => {
            const button = document.createElement('button');
            button.dataset['vendor'] = 'google';
            parent.append(button);
          },
        },
      },
    },
    turnstile: {
      render: (host: HTMLElement, options: { readonly action: string }) => {
        rendered.push(options.action);
        const widget = document.createElement('iframe');
        widget.dataset['vendor'] = 'turnstile';
        host.append(widget);
        return 'widget-1';
      },
      remove: () => undefined,
    },
  });
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};
const count = (host: HTMLElement, vendor: string): number =>
  host.querySelectorAll(`[data-vendor="${vendor}"]`).length;

describe('vendor steps are abortable and own their node (R4a c3 M-11)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stubSdks();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Google cancelled -> e-mail Turnstile renders -> Google again: the stale step never clears either node', async () => {
    const vendors = prodVendors();
    const host = document.createElement('div');

    const first = new AbortController();
    const google1 = vendors.oidc.idToken('GOOGLE', 'n'.repeat(43), host, 'en', first.signal);
    const settled1 = google1.then(
      () => 'resolved',
      (error: unknown) => (error instanceof VendorStepError ? error.reason : 'other'),
    );
    await flush();
    expect(count(host, 'google')).toBe(1);

    // Cancel: the step settles `cancelled` AT ONCE (not after 120 s) and takes only its own node
    first.abort();
    expect(await settled1).toBe('cancelled');
    expect(count(host, 'google')).toBe(0);

    // the e-mail form's Turnstile challenge renders into the same host and stays pending
    vi.advanceTimersByTime(1000);
    const turnstile = vendors.captcha.token(host, 'en', 'signin');
    turnstile.catch(() => undefined);
    await flush();
    expect(count(host, 'turnstile')).toBe(1);

    // a second Google attempt within 120 s gets a fresh button
    vi.advanceTimersByTime(1000);
    const second = new AbortController();
    const google2 = vendors.oidc.idToken('GOOGLE', 'm'.repeat(43), host, 'en', second.signal);
    google2.catch(() => undefined);
    await flush();
    expect(count(host, 'google')).toBe(1);

    // the first step's 120 s bound has passed: its timer was cleared by the cancel, so nothing of the newer steps is wiped
    vi.advanceTimersByTime(VENDOR_STEP_MS - 2000 + 500);
    await flush();
    expect(count(host, 'google')).toBe(1);
    expect(count(host, 'turnstile')).toBe(1);

    // cancelling the second Google step still leaves the e-mail challenge alone
    second.abort();
    await flush();
    expect(count(host, 'google')).toBe(0);
    expect(count(host, 'turnstile')).toBe(1);
  });

  it('the widget is rendered for the action the caller names (a token without it is refused by the API)', async () => {
    rendered.length = 0;
    const vendors = prodVendors();
    for (const action of ['signin', 'intake_session', 'checkout'] as const)
      vendors.captcha.token(document.createElement('div'), 'en', action).catch(() => undefined);
    await flush();
    expect(rendered).toEqual(['signin', 'intake_session', 'checkout']);
  });

  it('an aborted Turnstile step removes its own widget and rejects `cancelled`', async () => {
    const vendors = prodVendors();
    const host = document.createElement('div');
    const keep = document.createElement('span');
    host.append(keep);
    const step = new AbortController();
    const token = vendors.captcha.token(host, 'en', 'signin', step.signal);
    const settled = token.then(
      () => 'resolved',
      (error: unknown) => (error instanceof VendorStepError ? error.reason : 'other'),
    );
    await flush();
    expect(count(host, 'turnstile')).toBe(1);
    step.abort();
    expect(await settled).toBe('cancelled');
    expect(count(host, 'turnstile')).toBe(0);
    expect(keep.isConnected || host.contains(keep)).toBe(true);
  });

  it('failing control: the pre-fix cleanup (shared host, replaceChildren on the stale timer) wipes the e-mail challenge', async () => {
    const host = document.createElement('div');
    // the 14ab1e8 shape: the Google button rendered into `host`, its bound clearing `host` after VENDOR_STEP_MS whatever happened since
    const stale = setTimeout(() => host.replaceChildren(), VENDOR_STEP_MS);
    const vendors = prodVendors();
    const turnstile = vendors.captcha.token(host, 'en', 'signin');
    turnstile.catch(() => undefined);
    await flush();
    expect(count(host, 'turnstile')).toBe(1);
    vi.advanceTimersByTime(VENDOR_STEP_MS);
    // the assertion the fixed adapter passes fails here
    expect(count(host, 'turnstile')).toBe(0);
    clearTimeout(stale);
  });
});
