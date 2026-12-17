// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ENTRIES } from '@prometheus/copy/strings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VendorAdapters } from '../src/adapters/types';

// R4b carries with failing controls: M-12 (the disclosure shown and the hash sent are one decision; UZ never binds QA audio), M-15 (the prod
// voice adapter maps voice_region to the EU / global host pair and refuses an unknown region before any connection), N-K (a cancelled
// OAuth sign-in aborts its POST and revokes any refresh cookie a late answer set).

const signedInSpy = vi.hoisted(() => vi.fn());
const posts: { path: string; body: unknown; signal?: AbortSignal }[] = [];
let oauthAnswer: (signal: AbortSignal | undefined) => Promise<unknown> = async () => ({});

vi.mock('../src/session/app-session', () => ({
  session: {
    api: {
      post: vi.fn(async (path: string, body: unknown) => {
        posts.push({ path, body });
        return { session_id: 's', conversation_token: 't', voice_region: 'EU' };
      }),
    },
    auth: {
      post: vi.fn(async (path: string, body: unknown, options?: { signal?: AbortSignal }) => {
        posts.push({ path, body, ...(options?.signal === undefined ? {} : { signal: options.signal }) });
        if (path.endsWith('/auth/nonce')) return { nonce: 'n'.repeat(32) };
        if (path.includes('/auth/oauth/')) return oauthAnswer(options?.signal);
        return undefined;
      }),
    },
    signedIn: signedInSpy,
  },
}));

const cancelOnToken = new AbortController();
vi.mock('../src/adapters/ports', () => ({
  vendorAdapters: async (): Promise<VendorAdapters> => ({
    oidc: { idToken: async () => 'id-token' },
    captcha: { token: async () => 'turnstile' },
    voice: () => Promise.reject(new Error('unused')),
  }),
}));

const startSession = vi.fn(async () => ({ setMicMuted: vi.fn(), endSession: vi.fn(async () => undefined) }));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession } }));
vi.mock('@elevenlabs/client/worklets/audioConcatProcessor.js?url', () => ({ default: '/a.js' }));
vi.mock('@elevenlabs/client/worklets/rawAudioProcessor.js?url', () => ({ default: '/r.js' }));

afterEach(() => {
  posts.length = 0;
  vi.clearAllMocks();
});

describe('R4b M-12: startVoice binds the hash of the banner the controller decided', () => {
  it('ai banner -> store_audio false + its hash; QA banner -> store_audio true + its hash', async () => {
    const { startVoice } = await import('../src/intake/api');
    await startVoice({ locale: 'ru', disclosure: 'intake.voice.ai_banner', turnstile: 'x' });
    await startVoice({ locale: 'ru', disclosure: 'intake.voice.qa_audio_banner', turnstile: 'x' });
    const [plain, qa] = posts.map((p) => p.body as Record<string, unknown>);
    expect(plain).toMatchObject({
      store_audio: false,
      disclosure_copy_sha256: ENTRIES['intake.voice.ai_banner']?.sha256.ru,
    });
    expect(qa).toMatchObject({
      store_audio: true,
      disclosure_copy_sha256: ENTRIES['intake.voice.qa_audio_banner']?.sha256.ru,
    });
    // failing control: the two banners really hash differently (a shared hash would make this test vacuous)
    expect(ENTRIES['intake.voice.ai_banner']?.sha256.ru).not.toBe(
      ENTRIES['intake.voice.qa_audio_banner']?.sha256.ru,
    );
  });
});

describe('R4b M-15: prod voice region mapping', () => {
  it('EU selects the EU residency hosts; GLOBAL the global ones', async () => {
    const { prodVoice } = await import('../src/adapters/prod/voice');
    await prodVoice.start('token', () => undefined, { locale: 'en', greeting: '', region: 'EU' });
    await prodVoice.start('token', () => undefined, { locale: 'en', greeting: '', region: 'GLOBAL' });
    expect(startSession.mock.calls.map((c) => (c as unknown[])[0])).toMatchObject([
      {
        origin: 'wss://api.eu.residency.elevenlabs.io',
        livekitUrl: 'wss://livekit.rtc.eu.residency.elevenlabs.io',
      },
      { origin: 'wss://api.elevenlabs.io', livekitUrl: 'wss://livekit.rtc.elevenlabs.io' },
    ]);
  });

  it('an unknown or missing region refuses before any connection (never a default host the CSP blocks)', async () => {
    const { prodVoice } = await import('../src/adapters/prod/voice');
    const { VendorStepError } = await import('../src/adapters/types');
    for (const region of ['US', '', 'toString', undefined])
      await expect(
        prodVoice.start('token', () => undefined, {
          locale: 'en',
          greeting: '',
          region: region as never,
        }),
      ).rejects.toBeInstanceOf(VendorStepError);
    expect(startSession).not.toHaveBeenCalled();
  });
});

describe('R4b N-K: a cancelled OAuth sign-in', () => {
  it('passes the signal to POST /auth/oauth and revokes the cookie of an answer that lands after Cancel', async () => {
    const { signInWithProvider } = await import('../src/auth/sign-in');
    const cancel = new AbortController();
    oauthAnswer = async () => {
      cancel.abort(); // the person cancels while the answer (and its Set-Cookie) is arriving
      return { access_token: 'a', profile_completed: true };
    };
    await expect(signInWithProvider('GOOGLE', document.body, 'en', cancel.signal)).rejects.toMatchObject({
      reason: 'cancelled',
    });
    const oauth = posts.find((p) => p.path.includes('/auth/oauth/'));
    expect(oauth?.signal).toBe(cancel.signal);
    expect(posts.some((p) => p.path.endsWith('/auth/logout'))).toBe(true);
    expect(signedInSpy).not.toHaveBeenCalled();
  });

  it('an aborted request also revokes; failing control: a completed sign-in revokes nothing', async () => {
    const { signInWithProvider } = await import('../src/auth/sign-in');
    const cancel = new AbortController();
    oauthAnswer = async () => {
      cancel.abort();
      throw new Error('aborted');
    };
    await expect(signInWithProvider('APPLE', document.body, 'en', cancel.signal)).rejects.toMatchObject({
      reason: 'cancelled',
    });
    expect(posts.filter((p) => p.path.endsWith('/auth/logout'))).toHaveLength(1);
    posts.length = 0;
    oauthAnswer = async () => ({ access_token: 'a', profile_completed: true });
    await signInWithProvider('GOOGLE', document.body, 'en', cancelOnToken.signal);
    expect(posts.some((p) => p.path.endsWith('/auth/logout'))).toBe(false);
    expect(signedInSpy).toHaveBeenCalledTimes(1);
  });
});
