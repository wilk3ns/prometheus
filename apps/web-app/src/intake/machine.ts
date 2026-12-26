import type { FailureLike } from '@prometheus/ui-tokens/problem';

/**
 * The Stage 1 intake conversation as a pure state machine (T7 M-B2). The screen (a port of vault mockup/call.*) renders from this state
 * only; every side effect (microphone, Turnstile, `POST /intake/sessions`, the voice SDK, chat turns, `/complete`) lives in the controller,
 * which feeds the outcomes back as events. The mockup's own states map 1:1 onto it (orb: ai-speaking / listening / processing / muted;
 * phases: live / summary); the build adds the states a real conversation has and the mockup's script never reaches: the pre-call AI
 * disclosure (shown before any session exists), microphone permission, connecting, reconnecting, refusals, errors and completion.
 *
 * Invariants (unit-tested with failing controls):
 *  - no session is started before the person acted on the disclosure in front of them (`start` / the first chat message);
 *  - the microphone is asked for BEFORE a voice session is minted (a denied mic never spends the one free call);
 *  - a voice refusal (quota, concurrency, unavailable, cold traffic) or a missing microphone offers silent chat, never a dead end;
 *  - a transcript is display state only: it is never part of any event the controller reports elsewhere (telemetry carries the mode).
 */

export type Channel = 'voice' | 'chat';

export type Phase =
  /** before any session: the AI disclosure (COPY-U1) and the start control are on screen */
  | 'idle'
  /** voice: waiting for the browser's microphone permission */
  | 'mic'
  /** voice: the microphone was refused or is missing; silent chat is offered */
  | 'mic_blocked'
  /** Turnstile + `POST /intake/sessions` in flight */
  | 'starting'
  /** voice: the minted token is being connected */
  | 'connecting'
  /** the conversation runs (voice: the orb's own sub-state; chat: waiting for the person's message) */
  | 'live'
  /** chat: the person's message is with the assistant */
  | 'thinking'
  /** voice: the media connection dropped and is being re-established */
  | 'reconnecting'
  /** a refusal or failure, with the server's problem (shown through the problem presenter) */
  | 'error'
  /** the conversation is over; the profile is read back from the server (voice: the signed post-call fills it) */
  | 'ended'
  /** the mockup's summary phase: the person reviews and edits the profile */
  | 'review'
  | 'completing'
  /** `/complete` answered: matches are persisted (`intake_completed` is the server's event) */
  | 'completed';

export type Orb = 'ai-speaking' | 'listening' | 'processing';

export interface Message {
  readonly sender: 'agent' | 'student';
  readonly text: string;
  /** slots the server stored from this turn (chat), shown as the mockup's capture chip */
  readonly captured?: readonly string[];
  /**
   * R4b M-16: the server withheld the agent's reply (its reply guard). The screen draws a neutral agent-side notice in the person's
   * language instead of a silent dead turn; the withheld text itself never reaches the client.
   */
  readonly withheld?: true;
}

export interface IntakeState {
  readonly channel: Channel;
  readonly phase: Phase;
  readonly orb: Orb;
  readonly muted: boolean;
  readonly sessionId: string | null;
  /** which channel the running session belongs to (a session is one modality) */
  readonly sessionChannel: Channel | null;
  readonly messages: readonly Message[];
  /** the live caption (voice): the latest line and who said it */
  readonly caption: { readonly speaker: 'ai' | 'student'; readonly text: string } | null;
  readonly problem: FailureLike | null;
  /** voice was refused for this person (quota, unavailable, cold traffic, no microphone): the switch offers chat only */
  readonly voiceBlocked: boolean;
  /** a chat message typed before the session existed (it is sent as the first turn once the session starts) */
  readonly pending: string | null;
  /** how the conversation ended (the hard-cap banner when the agent ended it at its time limit) */
  readonly endedBy: 'user' | 'agent' | 'error' | null;
}

export type IntakeEvent =
  | { readonly type: 'START' }
  | { readonly type: 'MIC_GRANTED' }
  | { readonly type: 'MIC_BLOCKED' }
  | { readonly type: 'SESSION_STARTED'; readonly sessionId: string; readonly opening?: string }
  | { readonly type: 'START_FAILED'; readonly problem: FailureLike; readonly voiceRefused: boolean }
  | { readonly type: 'VOICE_CONNECTED' }
  | { readonly type: 'VOICE_MODE'; readonly mode: 'speaking' | 'listening' }
  | { readonly type: 'VOICE_MESSAGE'; readonly source: 'ai' | 'user'; readonly text: string }
  | { readonly type: 'VOICE_RECONNECTING' }
  | { readonly type: 'VOICE_RECONNECTED' }
  | { readonly type: 'VOICE_ENDED'; readonly by: 'user' | 'agent' | 'error' }
  | { readonly type: 'TOGGLE_MUTE' }
  | { readonly type: 'SWITCH_CHANNEL' }
  | { readonly type: 'CHAT_SEND'; readonly text: string }
  | {
      readonly type: 'CHAT_REPLY';
      readonly reply: string | null;
      readonly withheld: boolean;
      readonly captured: readonly string[];
    }
  | { readonly type: 'CHAT_FAILED'; readonly problem: FailureLike }
  | { readonly type: 'END' }
  | { readonly type: 'PROFILE_READY' }
  | { readonly type: 'RESUME' }
  | { readonly type: 'COMPLETE' }
  | { readonly type: 'COMPLETED' }
  | { readonly type: 'COMPLETE_FAILED'; readonly problem: FailureLike }
  | { readonly type: 'DISMISS' };

/** `voiceOff`: the deployment has no voice (ADR-S-T8-04 runtime config), so the screen is chat from the start and never offers the call. */
export function initialState(channel: Channel, voiceOff = false): IntakeState {
  return {
    channel,
    phase: 'idle',
    orb: 'listening',
    muted: false,
    sessionId: null,
    sessionChannel: null,
    messages: [],
    caption: null,
    problem: null,
    voiceBlocked: voiceOff,
    pending: null,
    endedBy: null,
  };
}

/** The orb the mockup draws for a state (`data-orb-state`): muted wins, as in mockup call.js `effectiveOrb`. */
export function orbOf(state: IntakeState): Orb | 'muted' {
  return state.muted ? 'muted' : state.orb;
}

/** Is a conversation running (the dock / composer act on it)? */
export const isLive = (state: IntakeState): boolean =>
  state.phase === 'live' || state.phase === 'thinking' || state.phase === 'reconnecting';

const VOICE_REFUSALS = new Set([
  'VOICE_QUOTA_EXHAUSTED',
  'VOICE_CONCURRENCY',
  'VOICE_SLOT_HELD',
  'VOICE_UNAVAILABLE',
  'DEPENDENCY_DEGRADED',
  'STATE_CONFLICT',
]);

/** A `POST /intake/sessions` (VOICE) refusal after which silent chat is the way on. */
export function voiceRefused(problem: FailureLike): boolean {
  return problem.code !== undefined && VOICE_REFUSALS.has(problem.code);
}

export function reduce(state: IntakeState, event: IntakeEvent): IntakeState {
  switch (event.type) {
    case 'START': {
      if (state.phase !== 'idle' && state.phase !== 'error') return state;
      if (state.channel === 'voice' && state.voiceBlocked) return state;
      // voice asks for the microphone before any session is minted; chat starts on its first message (CHAT_SEND)
      if (state.channel === 'voice') return { ...state, phase: 'mic', problem: null };
      return state;
    }
    case 'MIC_GRANTED':
      return state.phase === 'mic' ? { ...state, phase: 'starting' } : state;
    case 'MIC_BLOCKED':
      return state.phase === 'mic' ? { ...state, phase: 'mic_blocked', voiceBlocked: true } : state;
    case 'SESSION_STARTED': {
      if (state.phase !== 'starting') return state;
      const base = { ...state, sessionId: event.sessionId, sessionChannel: state.channel, problem: null };
      if (state.channel === 'voice') return { ...base, phase: 'connecting', orb: 'listening' };
      const opening: Message[] =
        event.opening === undefined ? [] : [{ sender: 'agent', text: event.opening }];
      const pending: Message[] = state.pending === null ? [] : [{ sender: 'student', text: state.pending }];
      return {
        ...base,
        phase: state.pending === null ? 'live' : 'thinking',
        messages: [...state.messages, ...opening, ...pending],
        pending: null,
      };
    }
    case 'START_FAILED':
      return {
        ...state,
        phase: 'error',
        problem: event.problem,
        pending: null,
        voiceBlocked: state.voiceBlocked || (state.channel === 'voice' && event.voiceRefused),
      };
    case 'VOICE_CONNECTED':
      return state.phase === 'connecting' ? { ...state, phase: 'live', orb: 'listening' } : state;
    case 'VOICE_MODE':
      if (state.channel !== 'voice' || !isLive(state)) return state;
      return { ...state, orb: event.mode === 'speaking' ? 'ai-speaking' : 'listening' };
    case 'VOICE_MESSAGE': {
      if (state.channel !== 'voice' || !(isLive(state) || state.phase === 'connecting')) return state;
      const sender = event.source === 'ai' ? 'agent' : 'student';
      return {
        ...state,
        // the person finished a turn: the agent is working on it until it speaks (the mockup's processing orb)
        orb: event.source === 'user' ? 'processing' : state.orb,
        caption: { speaker: event.source === 'ai' ? 'ai' : 'student', text: event.text },
        messages: [...state.messages, { sender, text: event.text }],
      };
    }
    case 'VOICE_RECONNECTING':
      return state.phase === 'live' ? { ...state, phase: 'reconnecting' } : state;
    case 'VOICE_RECONNECTED':
      return state.phase === 'reconnecting' ? { ...state, phase: 'live' } : state;
    case 'VOICE_ENDED': {
      if (state.sessionChannel !== 'voice' || state.phase === 'ended' || state.phase === 'review')
        return state;
      if (state.phase === 'connecting' && event.by === 'error')
        // the token was minted but no conversation ran: an error with the way on through chat
        return { ...state, phase: 'error', problem: { kind: 'network' }, endedBy: 'error', muted: false };
      return { ...state, phase: 'ended', endedBy: event.by, muted: false };
    }
    case 'TOGGLE_MUTE':
      return state.channel === 'voice' && isLive(state) ? { ...state, muted: !state.muted } : state;
    case 'SWITCH_CHANNEL': {
      // a running voice call is ended by the controller first (VOICE_ENDED, then the switch); captured slots live on the server
      const next: Channel = state.channel === 'voice' ? 'chat' : 'voice';
      if (next === 'voice' && state.voiceBlocked) return state;
      const voiceRunning =
        state.sessionChannel === 'voice' && (state.phase === 'connecting' || isLive(state));
      const busy = ['mic', 'starting', 'thinking', 'completing', 'completed', 'review'].includes(state.phase);
      if (voiceRunning || busy) return state;
      // a chat session that is still open is resumed where it was; anything else starts at the disclosure
      const resume = next === 'chat' && state.sessionChannel === 'chat' && state.sessionId !== null;
      return {
        ...state,
        channel: next,
        phase: resume ? 'live' : 'idle',
        problem: null,
        muted: false,
        endedBy: null,
      };
    }
    case 'CHAT_SEND': {
      const text = event.text.trim();
      if (state.channel !== 'chat' || text === '') return state;
      if (state.phase === 'idle' || state.phase === 'error')
        return state.sessionChannel === 'chat' && state.sessionId !== null
          ? {
              ...state,
              phase: 'thinking',
              problem: null,
              messages: [...state.messages, { sender: 'student', text }],
            }
          : { ...state, phase: 'starting', pending: text, problem: null };
      if (state.phase !== 'live') return state;
      return { ...state, phase: 'thinking', messages: [...state.messages, { sender: 'student', text }] };
    }
    case 'CHAT_REPLY': {
      if (state.phase !== 'thinking') return state;
      const messages = [...state.messages];
      const last = messages[messages.length - 1];
      if (last?.sender === 'student' && event.captured.length > 0)
        messages[messages.length - 1] = { ...last, captured: event.captured };
      if (event.reply !== null) messages.push({ sender: 'agent', text: event.reply });
      else if (event.withheld) messages.push({ sender: 'agent', text: '', withheld: true });
      return { ...state, phase: 'live', messages };
    }
    case 'CHAT_FAILED':
      return state.phase === 'thinking' ? { ...state, phase: 'error', problem: event.problem } : state;
    case 'END':
      // the person ends the conversation: voice waits for VOICE_ENDED from the call; chat is over at once
      if (state.channel === 'chat' && state.sessionChannel === 'chat' && state.sessionId !== null)
        return { ...state, phase: 'ended', endedBy: 'user' };
      return state;
    case 'PROFILE_READY':
      return state.phase === 'ended' ? { ...state, phase: 'review' } : state;
    case 'RESUME':
      // the mockup's "Return to call": a chat session continues; a finished voice call cannot be re-joined (one free call)
      return state.phase === 'review' && state.sessionChannel === 'chat'
        ? { ...state, channel: 'chat', phase: 'live', endedBy: null }
        : state;
    case 'COMPLETE':
      return state.phase === 'review' ? { ...state, phase: 'completing', problem: null } : state;
    case 'COMPLETED':
      return state.phase === 'completing' ? { ...state, phase: 'completed' } : state;
    case 'COMPLETE_FAILED':
      return state.phase === 'completing' ? { ...state, phase: 'review', problem: event.problem } : state;
    case 'DISMISS':
      if (state.phase === 'mic_blocked') return { ...state, phase: 'idle' };
      return state.problem === null
        ? state
        : { ...state, problem: null, phase: state.sessionId === null ? 'idle' : state.phase };
  }
}
