// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
/* eslint-disable @typescript-eslint/require-await -- the stubs mirror the async API functions they replace */
import { ApiProblemError } from '@prometheus/api-client';
import type { SlotKey } from '@prometheus/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VendorStepError, type VendorAdapters, type VoiceEvent } from '../src/adapters/types';
import { createIntakeController, wrapUpAt, type IntakeApi, type IntakeDeps } from '../src/intake/controller';

// T7 M-B2: the intake controller's side effects around the machine (mic before mint, voice client before mint, captcha, session start,
// chat turns, polling, PATCH /slots, /complete + matches, telemetry once per session), each with a failing control.

const GPA: SlotKey = 'gpa_normalized_100';
type Slot = { key: SlotKey; value: unknown; source: 'STT' | 'CHAT' | 'USER_EDITED' };

function harness(
  overrides: { mic?: 'granted' | 'blocked'; voice?: 'ok' | 'missing' | 'refuse-connect' } = {},
) {
  let emit: ((event: VoiceEvent) => void) | null = null;
  const order: string[] = [];
  const stored: Slot[] = [];
  const regions: string[] = [];
  const call = {
    setMuted: vi.fn(),
    end: vi.fn(() => (emit?.({ type: 'ended', by: 'user' }), Promise.resolve())),
  };
  const api = {
    startVoice: vi.fn(async (_args: { readonly disclosure: string }) => {
      order.push('mint');
      return {
        session_id: 'voice-1',
        conversation_token: 'fake-token.0123456789abcdef0123456789abcdef',
        voice_agent_profile: 'NO_AUDIO' as const,
        slot_expires_at: '2026-12-14T10:00:00Z',
        voice_region: 'EU' as const,
        max_duration_seconds: 480,
      };
    }),
    startChat: vi.fn(async () => {
      order.push('chat-start');
      return { session_id: 'chat-1', opening_line: 'Hi Aysel!' };
    }),
    readSession: vi.fn(async (id: string) => ({
      session_id: id,
      modality: 'WEBRTC_VOICE' as const,
      language: 'en' as const,
      status: 'ACTIVE' as const,
      voice_agent_profile: 'NO_AUDIO' as const,
      store_audio: false,
      current_slots: [...stored],
      completeness_pct: stored.length * 10,
    })),
    chatTurn: vi.fn(async (_id: string, text: string) => {
      order.push(`turn:${text}`);
      stored.push({ key: 'gpa_normalized_100', value: 91, source: 'CHAT' });
      return {
        reply: 'Which exams?',
        reply_withheld: null,
        turn: 1,
        slot_patches: [{ key: GPA, value: 91 }],
        rejected_patches: [],
        current_slots: [...stored],
        completeness_pct: 40,
      };
    }),
    patchSlot: vi.fn(async (_id: string, key: SlotKey, value: unknown) => {
      stored.push({ key, value, source: 'USER_EDITED' });
      return { current_slots: [...stored], completeness_pct: stored.length * 10 };
    }),
    complete: vi.fn(async () => ({
      profile_status: 'PROFILE_READY' as const,
      profile_version: 1,
      match_count: 2,
    })),
    listMatches: vi.fn(async () => ({
      matches: [
        {
          match_id: 'm1',
          fit_tier: 'ELIGIBLE_NOW' as const,
          program_name_en: 'Computer Science',
          university_name_en: 'University of Warsaw',
          country_iso2: 'PL',
          city_name_en: 'Warsaw',
          tuition_annual_eur: 2500,
        },
      ],
    })),
  } satisfies IntakeApi;
  const vendors: VendorAdapters = {
    oidc: { idToken: () => Promise.reject(new Error('unused')) },
    captcha: {
      token: () => {
        order.push('captcha');
        return Promise.resolve('turnstile-token');
      },
    },
    voice: () => {
      order.push('voice-client');
      if (overrides.voice === 'missing') return Promise.reject(new VendorStepError('unavailable'));
      return Promise.resolve({
        start: (
          _token: string,
          onEvent: (event: VoiceEvent) => void,
          options: { readonly region: 'GLOBAL' | 'EU' },
        ) => {
          order.push('connect');
          regions.push(options.region);
          if (overrides.voice === 'refuse-connect') return Promise.reject(new VendorStepError('unavailable'));
          emit = onEvent;
          return Promise.resolve(call);
        },
      });
    },
  };
  const track = vi.fn();
  const deps: IntakeDeps = {
    api,
    vendors: () => Promise.resolve(vendors),
    microphone: () => {
      order.push('mic');
      return Promise.resolve(overrides.mic ?? 'granted');
    },
    locale: () => 'en',
    greeting: () => 'Hi Aysel!',
    captchaHost: () => document.createElement('div'),
    track,
    label: (key) => key,
    pollMs: 1000,
    reviewPollMs: 10_000,
  };
  return { api, deps, order, stored, track, call, regions, voice: (event: VoiceEvent) => emit?.(event) };
}

/** A controller whose profile has loaded (non-UZ residency): the voice start waits for it (R4b M-12). */
function create(deps: IntakeDeps, channel: 'voice' | 'chat') {
  const c = createIntakeController(deps, channel);
  c.setResidency('other');
  return c;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe('intake controller: voice', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('mic -> voice client -> captcha -> mint -> connect, in that order; telemetry once with the mode only', async () => {
    const h = harness();
    const c = create(h.deps, 'voice');
    await c.start();
    expect(h.order).toEqual(['mic', 'voice-client', 'captcha', 'mint', 'connect']);
    expect(c.state.value.phase).toBe('connecting');
    h.voice({ type: 'connected' });
    expect(c.state.value.phase).toBe('live');
    expect(h.track).toHaveBeenCalledTimes(1);
    expect(h.track).toHaveBeenCalledWith('voice');
    // the caption is display state; it never reaches telemetry
    h.voice({ type: 'message', source: 'user', text: 'My GPA is 91' });
    expect(c.state.value.caption?.text).toBe('My GPA is 91');
    expect(JSON.stringify(h.track.mock.calls)).not.toContain('91');
    c.dispose();
  });

  it('R4b M-12: the request binds the disclosure the controller renders (default, QA audio on)', async () => {
    const h = harness();
    const c = create(h.deps, 'voice');
    expect(c.disclosureKey.value).toBe('intake.voice.ai_banner');
    await c.start();
    expect(h.api.startVoice.mock.calls[0]?.[0]).toMatchObject({ disclosure: 'intake.voice.ai_banner' });
    c.dispose();
    const q = harness();
    const qa = create(q.deps, 'voice');
    qa.setStoreAudio(true);
    expect(qa.disclosureKey.value).toBe('intake.voice.qa_audio_banner');
    await qa.start();
    expect(q.api.startVoice.mock.calls[0]?.[0]).toMatchObject({ disclosure: 'intake.voice.qa_audio_banner' });
    // the switch is frozen once a session exists
    qa.setStoreAudio(false);
    expect(qa.storeAudio.value).toBe(true);
    qa.dispose();
  });

  it('R4b M-12: UZ never binds QA audio, even with the switch flipped before the profile loaded; no start before it loads', async () => {
    const h = harness();
    const c = createIntakeController(h.deps, 'voice');
    c.setStoreAudio(true); // before the profile: refused (no residency yet)
    expect(c.storeAudio.value).toBe(false);
    await c.start(); // no voice session before the residency is known
    expect(h.api.startVoice).not.toHaveBeenCalled();
    c.setResidency('uz');
    c.setStoreAudio(true);
    expect([c.storeAudio.value, c.disclosureKey.value]).toEqual([false, 'intake.voice.ai_banner']);
    await c.start();
    expect(h.api.startVoice.mock.calls[0]?.[0]).toMatchObject({ disclosure: 'intake.voice.ai_banner' });
    c.dispose();
    // failing control: a non-UZ residency set after an early flip and a later flip binds QA audio, so the UZ case is not vacuous
    const o = harness();
    const other = createIntakeController(o.deps, 'voice');
    other.setResidency('other');
    other.setStoreAudio(true);
    await other.start();
    expect(o.api.startVoice.mock.calls[0]?.[0]).toMatchObject({ disclosure: 'intake.voice.qa_audio_banner' });
    // and a residency that turns out UZ after a flip clears the switch
    const late = createIntakeController(harness().deps, 'voice');
    late.setResidency('other');
    late.setStoreAudio(true);
    late.setResidency('uz');
    expect([late.storeAudio.value, late.disclosureKey.value]).toEqual([false, 'intake.voice.ai_banner']);
    other.dispose();
    late.dispose();
  });

  it('R4b M-16: a withheld reply is forwarded as withheld (the notice), never dropped', async () => {
    const h = harness();
    h.api.chatTurn.mockImplementationOnce(
      async () =>
        ({
          reply: null,
          reply_withheld: 'CLAIM_GUARD',
          turn: 1,
          slot_patches: [],
          rejected_patches: [],
          current_slots: [],
          completeness_pct: 0,
        }) as never,
    );
    const c = create(h.deps, 'chat');
    await c.start();
    await c.sendChat('hello');
    await flush();
    const last = c.state.value.messages[c.state.value.messages.length - 1];
    expect(last).toMatchObject({ sender: 'agent', withheld: true });
    c.dispose();
  });

  it("connects to the server's voice_region (ADR-S-T7-24), never a default", async () => {
    const h = harness();
    const c = create(h.deps, 'voice');
    await c.start();
    expect(h.regions).toEqual(['EU']);
    c.dispose();
  });

  it("the timer's limit and the wrap-up warning follow the server's max_duration_seconds (no 480 assumption)", async () => {
    const h = harness();
    h.api.startVoice.mockImplementationOnce(async () => ({
      session_id: 'voice-1',
      conversation_token: 'fake-token.0123456789abcdef0123456789abcdef',
      voice_agent_profile: 'NO_AUDIO' as const,
      slot_expires_at: '2026-12-14T10:00:00Z',
      voice_region: 'EU' as const,
      max_duration_seconds: 435,
    }));
    const c = create(h.deps, 'voice');
    expect(c.maxDuration.value).toBeNull();
    expect(wrapUpAt(c.maxDuration.value)).toBe(Number.POSITIVE_INFINITY);
    await c.start();
    expect(c.maxDuration.value).toBe(435);
    // RETRY cap 435 s: the warning opens at 345 s, not at the FREE call's 390 s
    expect(wrapUpAt(c.maxDuration.value)).toBe(345);
    expect(wrapUpAt(480)).toBe(390);
    expect(wrapUpAt(465)).toBe(375);
    // failing control: a different minted cap moves the warning
    expect(wrapUpAt(480)).not.toBe(wrapUpAt(435));
    c.dispose();
  });

  it('an idempotent replay without a conversation token never connects (the call ends; nothing is re-minted)', async () => {
    const h = harness();
    h.api.startVoice.mockImplementationOnce(
      async () =>
        ({
          session_id: 'voice-1',
          voice_agent_profile: 'NO_AUDIO' as const,
          slot_expires_at: '2026-12-14T10:00:00Z',
          voice_region: 'GLOBAL' as const,
          max_duration_seconds: 480,
        }) as never,
    );
    const c = create(h.deps, 'voice');
    await c.start();
    expect(h.order).not.toContain('connect');
    expect(h.api.startVoice).toHaveBeenCalledTimes(1);
    expect(c.state.value.phase).not.toBe('live');
    c.dispose();
  });

  it('a refused microphone never mints (the free call is not spent); silent chat is offered', async () => {
    const h = harness({ mic: 'blocked' });
    const c = create(h.deps, 'voice');
    await c.start();
    expect(h.api.startVoice).not.toHaveBeenCalled();
    expect(c.state.value.phase).toBe('mic_blocked');
    expect(c.state.value.voiceBlocked).toBe(true);
    await c.switchChannel();
    expect(c.state.value.channel).toBe('chat');
    // failing control: with the microphone granted the same flow DOES mint
    const g = harness();
    await create(g.deps, 'voice').start();
    expect(g.api.startVoice).toHaveBeenCalledTimes(1);
  });

  it('a build without a voice client never mints; it ends in the voice-unavailable refusal (chat offered)', async () => {
    const h = harness({ voice: 'missing' });
    const c = create(h.deps, 'voice');
    await c.start();
    expect(h.api.startVoice).not.toHaveBeenCalled();
    expect(c.state.value.phase).toBe('error');
    expect(c.state.value.problem?.code).toBe('VOICE_UNAVAILABLE');
    expect(c.state.value.voiceBlocked).toBe(true);
  });

  it('a server refusal (quota) is the problem shown and blocks voice', async () => {
    const h = harness();
    h.api.startVoice.mockRejectedValueOnce(
      new ApiProblemError({
        status: 403,
        code: 'VOICE_QUOTA_EXHAUSTED',
        title: 'quota',
        type: 'about:blank',
        trace_id: '',
      } as never),
    );
    const c = create(h.deps, 'voice');
    await c.start();
    expect(c.state.value.phase).toBe('error');
    expect(c.state.value.problem?.code).toBe('VOICE_QUOTA_EXHAUSTED');
    expect(c.state.value.voiceBlocked).toBe(true);
  });

  it('polls the session while live (toast for new slots), then the review keeps reading until the post-call lands', async () => {
    const h = harness();
    const c = create(h.deps, 'voice');
    await c.start();
    h.voice({ type: 'connected' });
    h.stored.push({ key: 'diploma_type', value: 'IB', source: 'STT' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(c.slots.value['diploma_type']).toBe('IB');
    expect(c.toast.value).toBe('diploma_type');
    await vi.advanceTimersByTimeAsync(2300);
    expect(c.toast.value).toBeNull();
    expect(c.elapsed.value).toBe(3);
    await c.end();
    await flush();
    expect(c.state.value.phase).toBe('review');
    expect(c.reading.value).toBe(true);
    // the signed post-call lands after the call: the review picks it up without a reload
    h.stored.push({ key: 'gpa_normalized_100', value: 88, source: 'STT' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(c.slots.value['gpa_normalized_100']).toBe(88);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(c.reading.value).toBe(false);
    c.dispose();
  });

  it('mute reaches the call; switching to chat mid-call ends the call first and lands in chat', async () => {
    const h = harness();
    const c = create(h.deps, 'voice');
    await c.start();
    h.voice({ type: 'connected' });
    c.toggleMute();
    expect(h.call.setMuted).toHaveBeenCalledWith(true);
    await c.switchChannel();
    expect(h.call.end).toHaveBeenCalledTimes(1);
    expect(c.state.value.channel).toBe('chat');
    expect(c.state.value.phase).toBe('idle');
    // the ended call did not open the review
    expect(c.state.value.phase).not.toBe('review');
  });

  it('a minted token that cannot connect ends in an error, not a dead orb', async () => {
    const h = harness({ voice: 'refuse-connect' });
    const c = create(h.deps, 'voice');
    await c.start();
    expect(c.state.value.phase).toBe('error');
    expect(c.state.value.problem?.kind).toBe('network');
  });
});

describe('intake controller: silent chat, edits, completion', () => {
  it('the first message starts the session (captcha first), then goes as the first turn; captured slots chip it', async () => {
    const h = harness();
    const c = create(h.deps, 'chat');
    await c.sendChat('I have a 91 GPA');
    expect(h.order).toEqual(['captcha', 'chat-start', 'turn:I have a 91 GPA']);
    const messages = c.state.value.messages;
    expect(messages.map((m) => m.sender)).toEqual(['agent', 'student', 'agent']);
    expect(messages[1]?.captured).toEqual(['gpa_normalized_100']);
    expect(c.state.value.phase).toBe('live');
    expect(h.track).toHaveBeenCalledWith('chat');
    await c.sendChat('IELTS 7');
    expect(h.api.startChat).toHaveBeenCalledTimes(1);
    expect(h.track).toHaveBeenCalledTimes(1);
  });

  it('a failed turn is shown as a problem and can be sent again', async () => {
    const h = harness();
    const c = create(h.deps, 'chat');
    await c.sendChat('hello');
    h.api.chatTurn.mockRejectedValueOnce(new TypeError('fetch failed'));
    await c.sendChat('second');
    expect(c.state.value.phase).toBe('error');
    expect(c.state.value.problem).not.toBeNull();
    c.dismiss();
    await c.sendChat('second again');
    expect(c.state.value.phase).toBe('live');
  });

  it('edits go to PATCH /slots and the server answer marks the slot edited; a refused edit is reported', async () => {
    const h = harness();
    const c = create(h.deps, 'chat');
    await c.sendChat('hello');
    expect(await c.patch('annual_budget_eur', 9000)).toBe(true);
    expect(h.api.patchSlot).toHaveBeenCalledWith('chat-1', 'annual_budget_eur', 9000);
    expect(c.edited.value.has('annual_budget_eur')).toBe(true);
    h.api.patchSlot.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await c.patch('annual_budget_eur', 1)).toBe(false);
    expect(c.slotProblem.value?.key).toBe('annual_budget_eur');
  });

  it('end -> review -> complete -> matches; a refused completion returns to the review with the problem', async () => {
    const h = harness();
    const c = create(h.deps, 'chat');
    await c.sendChat('hello');
    await c.end();
    expect(c.state.value.phase).toBe('review');
    h.api.complete.mockRejectedValueOnce(new TypeError('fetch failed'));
    await c.complete();
    expect(c.state.value.phase).toBe('review');
    expect(c.state.value.problem).not.toBeNull();
    await c.complete();
    expect(c.state.value.phase).toBe('completed');
    expect(c.matches.value?.count).toBe(2);
    expect(c.matches.value?.rows[0]?.university_name_en).toBe('University of Warsaw');
    // failing control: completing twice does not call the server again
    await c.complete();
    expect(h.api.complete).toHaveBeenCalledTimes(2);
  });

  it('"Return to call" resumes a chat session', async () => {
    const h = harness();
    const c = create(h.deps, 'chat');
    await c.sendChat('hello');
    await c.end();
    c.resume();
    expect(c.state.value.phase).toBe('live');
  });
});
