// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { describe, expect, it, vi } from 'vitest';
import {
  initialState,
  isLive,
  orbOf,
  reduce,
  voiceRefused,
  type IntakeEvent,
  type IntakeState,
} from '../src/intake/machine';

// T7 M-B2: the intake conversation state machine (voice + silent chat), every state the screen draws, with failing controls.

const run = (state: IntakeState, ...events: IntakeEvent[]): IntakeState => events.reduce(reduce, state);
const voiceLive = (): IntakeState =>
  run(
    initialState('voice'),
    { type: 'START' },
    { type: 'MIC_GRANTED' },
    { type: 'SESSION_STARTED', sessionId: 's-voice' },
    { type: 'VOICE_CONNECTED' },
  );
const chatLive = (): IntakeState =>
  run(
    initialState('chat'),
    { type: 'CHAT_SEND', text: 'Hi' },
    { type: 'SESSION_STARTED', sessionId: 's-chat', opening: 'Hi Aysel!' },
    { type: 'CHAT_REPLY', reply: 'Which diploma?', withheld: false, captured: [] },
  );

describe('intake machine: voice', () => {
  it('idle -> microphone -> starting -> connecting -> live; the mic is asked BEFORE any session exists', () => {
    let s = initialState('voice');
    expect(s.phase).toBe('idle');
    s = reduce(s, { type: 'START' });
    expect(s.phase).toBe('mic');
    expect(s.sessionId).toBeNull();
    // failing control: a session answer before the microphone was granted is ignored
    expect(reduce(s, { type: 'SESSION_STARTED', sessionId: 'x' }).sessionId).toBeNull();
    s = reduce(s, { type: 'MIC_GRANTED' });
    expect(s.phase).toBe('starting');
    s = reduce(s, { type: 'SESSION_STARTED', sessionId: 's1' });
    expect([s.phase, s.sessionId, s.sessionChannel]).toEqual(['connecting', 's1', 'voice']);
    s = reduce(s, { type: 'VOICE_CONNECTED' });
    expect([s.phase, orbOf(s)]).toEqual(['live', 'listening']);
  });

  it('a refused or missing microphone blocks voice and offers chat; no session is started', () => {
    let s = run(initialState('voice'), { type: 'START' }, { type: 'MIC_BLOCKED' });
    expect([s.phase, s.voiceBlocked, s.sessionId]).toEqual(['mic_blocked', true, null]);
    // START cannot retry voice; the switch can only go to chat
    expect(reduce(s, { type: 'START' }).phase).toBe('mic_blocked');
    s = reduce(s, { type: 'SWITCH_CHANNEL' });
    expect([s.channel, s.phase]).toEqual(['chat', 'idle']);
    expect(reduce(s, { type: 'SWITCH_CHANNEL' }).channel).toBe('chat');
  });

  it('orb follows the agent: speaking -> ai-speaking, a finished student turn -> processing, mute wins', () => {
    let s = reduce(voiceLive(), { type: 'VOICE_MODE', mode: 'speaking' });
    expect(orbOf(s)).toBe('ai-speaking');
    s = reduce(s, { type: 'VOICE_MESSAGE', source: 'ai', text: 'Hi! Which diploma?' });
    expect(s.caption).toEqual({ speaker: 'ai', text: 'Hi! Which diploma?' });
    s = reduce(s, { type: 'VOICE_MODE', mode: 'listening' });
    expect(orbOf(s)).toBe('listening');
    s = reduce(s, { type: 'VOICE_MESSAGE', source: 'user', text: 'An Azerbaijani attestat' });
    expect([orbOf(s), s.caption?.speaker]).toEqual(['processing', 'student']);
    s = reduce(s, { type: 'TOGGLE_MUTE' });
    expect(orbOf(s)).toBe('muted');
    s = reduce(s, { type: 'TOGGLE_MUTE' });
    expect(orbOf(s)).toBe('processing');
    expect(s.messages.map((m) => m.sender)).toEqual(['agent', 'student']);
  });

  it('reconnecting and back; a drop while connecting is an error with chat as the way on', () => {
    let s = reduce(voiceLive(), { type: 'VOICE_RECONNECTING' });
    expect([s.phase, isLive(s)]).toEqual(['reconnecting', true]);
    s = reduce(s, { type: 'VOICE_RECONNECTED' });
    expect(s.phase).toBe('live');
    const connecting = run(
      initialState('voice'),
      { type: 'START' },
      { type: 'MIC_GRANTED' },
      { type: 'SESSION_STARTED', sessionId: 's2' },
    );
    const failed = reduce(connecting, { type: 'VOICE_ENDED', by: 'error' });
    expect([failed.phase, failed.problem?.kind]).toEqual(['error', 'network']);
    expect(reduce(failed, { type: 'SWITCH_CHANNEL' }).channel).toBe('chat');
  });

  it('a voice refusal from the server blocks voice for the visit and keeps chat open', () => {
    for (const code of [
      'VOICE_QUOTA_EXHAUSTED',
      'VOICE_UNAVAILABLE',
      'VOICE_CONCURRENCY',
      'STATE_CONFLICT',
    ]) {
      const problem = { status: 429, code };
      expect(voiceRefused(problem), code).toBe(true);
      const s = run(
        initialState('voice'),
        { type: 'START' },
        { type: 'MIC_GRANTED' },
        { type: 'START_FAILED', problem, voiceRefused: voiceRefused(problem) },
      );
      expect([s.phase, s.voiceBlocked]).toEqual(['error', true]);
      expect(reduce(s, { type: 'START' }).phase).toBe('error');
    }
    // failing control: a Turnstile failure is not a voice refusal (the person may try again)
    const turnstile = { status: 403, code: 'TURNSTILE_FAILED' };
    expect(voiceRefused(turnstile)).toBe(false);
    const s = run(
      initialState('voice'),
      { type: 'START' },
      { type: 'MIC_GRANTED' },
      { type: 'START_FAILED', problem: turnstile, voiceRefused: false },
    );
    expect(s.voiceBlocked).toBe(false);
    expect(reduce(s, { type: 'START' }).phase).toBe('mic');
  });

  it('ended by the person, by the agent (time limit) or by an error -> ended -> review once the profile is read back', () => {
    for (const by of ['user', 'agent', 'error'] as const) {
      let s = reduce(voiceLive(), { type: 'VOICE_ENDED', by });
      expect([s.phase, s.endedBy, s.muted]).toEqual(['ended', by, false]);
      // failing control: a second end is ignored
      expect(reduce(s, { type: 'VOICE_ENDED', by: 'error' }).endedBy).toBe(by);
      s = reduce(s, { type: 'PROFILE_READY' });
      expect(s.phase).toBe('review');
      // a finished voice call cannot be re-joined
      expect(reduce(s, { type: 'RESUME' }).phase).toBe('review');
    }
  });

  it('the channel switch never abandons a running call: the controller ends it first', () => {
    const s = voiceLive();
    expect(reduce(s, { type: 'SWITCH_CHANNEL' })).toBe(s);
    const ended = reduce(s, { type: 'VOICE_ENDED', by: 'user' });
    const chat = reduce(ended, { type: 'SWITCH_CHANNEL' });
    expect([chat.channel, chat.phase]).toEqual(['chat', 'idle']);
  });
});

describe('intake machine: silent chat', () => {
  it('the first message starts the session (the AI banner was on screen), then is sent as the first turn', () => {
    let s = reduce(initialState('chat'), { type: 'CHAT_SEND', text: '  Hi  ' });
    expect([s.phase, s.pending, s.sessionId]).toEqual(['starting', 'Hi', null]);
    s = reduce(s, { type: 'SESSION_STARTED', sessionId: 'c1', opening: 'Hi Aysel!' });
    expect(s.phase).toBe('thinking');
    expect(s.messages).toEqual([
      { sender: 'agent', text: 'Hi Aysel!' },
      { sender: 'student', text: 'Hi' },
    ]);
    // failing control: an empty message starts nothing
    expect(reduce(initialState('chat'), { type: 'CHAT_SEND', text: '   ' }).phase).toBe('idle');
  });

  it('thinking -> reply with the captured chip on the student bubble; a null reply with no reason adds no bubble', () => {
    let s = chatLive();
    s = reduce(s, { type: 'CHAT_SEND', text: 'Attestat, 11 years' });
    expect(s.phase).toBe('thinking');
    // failing control: no second message while one is in flight
    expect(reduce(s, { type: 'CHAT_SEND', text: 'again' }).messages).toHaveLength(s.messages.length);
    s = reduce(s, { type: 'CHAT_REPLY', reply: null, withheld: false, captured: ['Diploma'] });
    expect(s.phase).toBe('live');
    expect(s.messages[s.messages.length - 1]).toEqual({
      sender: 'student',
      text: 'Attestat, 11 years',
      captured: ['Diploma'],
    });
  });

  it('R4b M-16: a withheld reply becomes a neutral agent-side notice and keeps the captured chip', () => {
    let s = reduce(chatLive(), { type: 'CHAT_SEND', text: 'Attestat, 11 years' });
    s = reduce(s, { type: 'CHAT_REPLY', reply: null, withheld: true, captured: ['Diploma'] });
    expect(s.phase).toBe('live');
    expect(s.messages.slice(-2)).toEqual([
      { sender: 'student', text: 'Attestat, 11 years', captured: ['Diploma'] },
      { sender: 'agent', text: '', withheld: true },
    ]);
  });

  it('a failed turn is an error; the next message continues the same session', () => {
    let s = reduce(chatLive(), { type: 'CHAT_SEND', text: 'GPA 85' });
    s = reduce(s, { type: 'CHAT_FAILED', problem: { status: 429, code: 'RATE_LIMITED' } });
    expect([s.phase, s.problem?.code]).toEqual(['error', 'RATE_LIMITED']);
    s = reduce(s, { type: 'CHAT_SEND', text: 'GPA 85' });
    expect([s.phase, s.sessionId]).toEqual(['thinking', 's-chat']);
  });

  it('end -> ended -> review -> resume (chat continues) -> end -> review -> complete -> completed', () => {
    let s = reduce(chatLive(), { type: 'END' });
    expect(s.phase).toBe('ended');
    s = reduce(s, { type: 'PROFILE_READY' });
    s = reduce(s, { type: 'RESUME' });
    expect(s.phase).toBe('live');
    s = run(s, { type: 'END' }, { type: 'PROFILE_READY' }, { type: 'COMPLETE' });
    expect(s.phase).toBe('completing');
    const refused = reduce(s, {
      type: 'COMPLETE_FAILED',
      problem: { status: 422, code: 'VALIDATION_FAILED' },
    });
    expect([refused.phase, refused.problem?.code]).toEqual(['review', 'VALIDATION_FAILED']);
    s = reduce(s, { type: 'COMPLETED' });
    expect(s.phase).toBe('completed');
    // failing control: completion is not reachable from a live conversation
    expect(reduce(chatLive(), { type: 'COMPLETE' }).phase).toBe('live');
  });

  it('switching to voice keeps the open chat session; switching back resumes it', () => {
    const s = reduce(chatLive(), { type: 'SWITCH_CHANNEL' });
    expect([s.channel, s.phase, s.sessionId]).toEqual(['voice', 'idle', 's-chat']);
    expect(reduce(s, { type: 'SWITCH_CHANNEL' }).phase).toBe('live');
  });
});

describe('VoiceClientPort local stand-in (ADR-S-T7-12)', () => {
  it('connects only with a local-fake token, speaks the configured opening, then listens; end reports once', async () => {
    vi.useFakeTimers();
    try {
      const { localVoice } = await import('../src/adapters/local/voice');
      const { VendorStepError } = await import('../src/adapters/types');
      // failing control: anything but the local fake's token shape is refused (no vendor token ever reaches it)
      await expect(
        localVoice.start('eyJhbGciOi.real.vendor', () => undefined, {
          locale: 'en',
          greeting: 'Hi',
          region: 'GLOBAL',
        }),
      ).rejects.toBeInstanceOf(VendorStepError);
      const events: unknown[] = [];
      const call = await localVoice.start(`fake-token.${'a'.repeat(32)}`, (e) => events.push(e), {
        locale: 'en',
        greeting: 'Hi Aysel!',
        region: 'GLOBAL',
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(events).toEqual([
        { type: 'connected' },
        { type: 'mode', mode: 'speaking' },
        { type: 'message', source: 'ai', text: 'Hi Aysel!' },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(events[3]).toEqual({ type: 'mode', mode: 'listening' });
      await call.end();
      await call.end();
      expect(events.filter((e) => (e as { type: string }).type === 'ended')).toEqual([
        { type: 'ended', by: 'user' },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
