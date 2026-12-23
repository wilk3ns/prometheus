// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import { installRuntimeConfig } from './runtime';
import { QueryClient, QueryClientProvider } from '@tanstack/preact-query';
import { cleanup, render, screen } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignInScreen } from '../src/auth/SignInScreen';
import { APP_COPY } from '../src/copy';
import { initialState, reduce } from '../src/intake/machine';
import { setLocale } from '../src/locale';
import { MOCKUP_SIGNIN } from '../src/mockup/signin-copy';
import { mintTelegramLink, TelegramSettingsRow } from '../src/portal/TelegramLink';

// T8 P3: the deployment's capability switches hide what is off, whatever adapter set the build carries, and never load vendor code for it.

const prod = vi.hoisted(() => ({
  captcha: vi.fn(() => Promise.resolve('real-turnstile-token')),
  idToken: vi.fn(() => Promise.resolve('id-token')),
  voice: vi.fn(() => Promise.resolve({ start: vi.fn() })),
}));
vi.mock('../src/adapters/prod/vendors', () => ({
  prodVendors: () => ({
    oidc: { idToken: prod.idToken },
    captcha: { token: prod.captcha },
    voice: prod.voice,
  }),
}));
const stripe = vi.hoisted(() => ({ loaded: vi.fn() }));
vi.mock('../src/adapters/prod/payment-ui', () => {
  stripe.loaded();
  return { stripePaymentUi: () => ({ mount: vi.fn() }) };
});
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  setLocale('en');
});
afterEach(() => {
  cleanup();
  installRuntimeConfig();
});

// the ports and the payment port load their adapter set once per page: each case gets a fresh module (no rendering in these two blocks)
const ports = async () => {
  vi.resetModules();
  return (await import('../src/adapters/ports')).vendorAdapters();
};
const host = (): HTMLElement => document.createElement('div');

describe('vendor ports under the runtime switches', () => {
  it('Turnstile off (rehearsal only): the rehearsal token, no widget, no SDK', async () => {
    installRuntimeConfig({ vendorMode: 'rehearsal', turnstileSiteKey: null });
    const set = await ports();
    const { REHEARSAL_BOT_TOKEN } = await import('../src/adapters/ports');
    await expect(set.captcha.token(host(), 'en', 'checkout')).resolves.toBe(REHEARSAL_BOT_TOKEN);
    expect(prod.captcha).not.toHaveBeenCalled();
  });

  it('control: with a site key the real captcha step runs', async () => {
    await expect((await ports()).captcha.token(host(), 'en', 'checkout')).resolves.toBe(
      'real-turnstile-token',
    );
    expect(prod.captcha).toHaveBeenCalledOnce();
  });

  it('a provider without a client id is unavailable before its SDK step; the other one still runs', async () => {
    installRuntimeConfig({ googleClientId: null });
    const set = await ports();
    const signal = new AbortController().signal;
    await expect(set.oidc.idToken('GOOGLE', 'n', host(), 'en', signal)).rejects.toMatchObject({
      reason: 'unavailable',
    });
    expect(prod.idToken).not.toHaveBeenCalled();
    await expect(set.oidc.idToken('APPLE', 'n', host(), 'en', signal)).resolves.toBe('id-token');
  });

  it('voice off: the voice client never loads', async () => {
    installRuntimeConfig({ voice: false });
    await expect((await ports()).voice()).rejects.toMatchObject({ reason: 'unavailable' });
    expect(prod.voice).not.toHaveBeenCalled();
  });
});

describe('payments under the runtime switch', () => {
  it('no publishable key: the port refuses before Stripe.js is even imported (the card form shows its unavailable state)', async () => {
    installRuntimeConfig({ stripePublishableKey: null });
    vi.resetModules();
    const { paymentUi } = await import('../src/adapters/payment');
    await expect(paymentUi()).rejects.toThrow(/payments are off/);
    expect(stripe.loaded).not.toHaveBeenCalled();
  });

  it('control: with a key the Stripe adapter loads', async () => {
    vi.resetModules();
    const { paymentUi } = await import('../src/adapters/payment');
    await expect(paymentUi()).resolves.toBeDefined();
    expect(stripe.loaded).toHaveBeenCalledOnce();
  });
});

describe('sign-in card under the runtime switches', () => {
  const mount = () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SignInScreen variant="login" />
      </QueryClientProvider>,
    );
  };
  const google = MOCKUP_SIGNIN.en.authGoogle;
  const apple = MOCKUP_SIGNIN.en.authApple;

  it('both providers on: both buttons and the "or" divider (control)', () => {
    mount();
    expect(screen.getByRole('button', { name: google })).toBeTruthy();
    expect(screen.getByRole('button', { name: apple })).toBeTruthy();
    expect(screen.getByText(APP_COPY.en.signIn.or)).toBeTruthy();
  });

  it('a provider that is off has no button', () => {
    installRuntimeConfig({ appleClientId: null });
    mount();
    expect(screen.getByRole('button', { name: google })).toBeTruthy();
    expect(screen.queryByRole('button', { name: apple })).toBeNull();
  });

  it('no provider: the e-mail form alone, without an "or" that leads nowhere', () => {
    installRuntimeConfig({ googleClientId: null, appleClientId: null });
    mount();
    expect(screen.queryByRole('button', { name: google })).toBeNull();
    expect(screen.queryByRole('button', { name: apple })).toBeNull();
    expect(screen.queryByText(APP_COPY.en.signIn.or)).toBeNull();
    expect(screen.getByLabelText(APP_COPY.en.signIn.emailLabel)).toBeTruthy();
  });
});

describe('Telegram under the runtime switch', () => {
  it('off: no Settings row (control: on, the row and its button)', () => {
    const { container, unmount } = render(<TelegramSettingsRow />);
    expect(container.querySelector('#settingsTelegramBtn')).not.toBeNull();
    unmount();
    installRuntimeConfig({ telegramBot: null });
    expect(render(<TelegramSettingsRow />).container.querySelector('#settingsTelegramRow')).toBeNull();
  });

  it('off: a link is never minted', async () => {
    installRuntimeConfig({ telegramBot: null });
    await expect(mintTelegramLink()).rejects.toThrow(/Telegram is off/);
  });
});

describe('intake with voice off', () => {
  it('starts in chat and can never switch to the call', () => {
    const state = initialState('chat', true);
    expect(state.channel).toBe('chat');
    expect(state.voiceBlocked).toBe(true);
    expect(reduce(state, { type: 'SWITCH_CHANNEL' })).toBe(state);
    // control: with voice on, the switch to the call is offered
    expect(reduce(initialState('chat'), { type: 'SWITCH_CHANNEL' }).channel).toBe('voice');
  });
});
