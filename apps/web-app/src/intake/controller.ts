import { failureView } from '@prometheus/api-client';
import type { SlotKey } from '@prometheus/contracts';
import { computed, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import type { FailureLike } from '@prometheus/ui-tokens/problem';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { VendorStepError, type VendorAdapters, type VoiceCall, type VoiceEvent } from '../adapters/types';
import type * as Api from './api';
import type { DisclosureKey } from './api';
import {
  initialState,
  isLive,
  reduce,
  voiceRefused,
  type Channel,
  type IntakeEvent,
  type IntakeState,
} from './machine';
import { isSlotKey, type SlotMap } from './slots';

/**
 * The intake's side effects (T7 M-B2), around the pure machine (machine.ts): microphone check -> CaptchaPort -> `POST /intake/sessions`
 * -> VoiceClientPort (voice) or chat turns (`POST .../messages`); `GET /intake/sessions/:id` polling while a voice call runs and after it
 * ends (the agent's tool calls and the signed post-call fill the slots server-side); `PATCH .../slots` from the typed editors;
 * `/complete`, then `GET /matches`. Everything the screen draws is a signal here; nothing is stored (zero storage, ADR-S-T7-07).
 *
 * Rules kept (unit-tested, test/intake-controller.test.ts):
 *  - the microphone is asked and the voice client is loaded BEFORE a voice session is minted: a refused microphone or a build without
 *    voice never spends the one free call; both end in the designed chat fallback (`voiceBlocked`);
 *  - `intake_started` is tracked once per started session, with the mode only (never transcript text, never a slot);
 *  - a refusal is shown through the problem presenter (`problem`), never a guessed text;
 *  - the controller never decides a slot's validity or a completion: the server's answer replaces the local view every time.
 */

export type IntakeApi = Pick<
  typeof Api,
  'startVoice' | 'startChat' | 'readSession' | 'chatTurn' | 'patchSlot' | 'complete' | 'listMatches'
>;

export interface IntakeDeps {
  readonly api: IntakeApi;
  readonly vendors: () => Promise<VendorAdapters>;
  readonly microphone: () => Promise<'granted' | 'blocked'>;
  readonly locale: () => UiLocale;
  /** What the voice agent opens with (COPY-U1 `intake.voice.opening_line`); only the local voice stand-in speaks it. */
  readonly greeting: () => string;
  /** Where a visible Turnstile challenge may render. */
  readonly captchaHost: () => HTMLElement;
  /** `trackIntakeStarted` (telemetry.ts): the mode only. */
  readonly track: (mode: Channel) => void;
  /** Human labels of captured slots (the capture chip / toast). */
  readonly label: (key: SlotKey) => string;
  readonly pollMs?: number;
  /** How long the review keeps reading the profile after a voice call (the signed post-call lands asynchronously). */
  readonly reviewPollMs?: number;
}

export interface MatchPreview {
  readonly count: number;
  readonly rows: readonly Api.MatchRow[];
}

export interface IntakeController {
  readonly state: Signal<IntakeState>;
  readonly slots: Signal<SlotMap>;
  /** slots the person edited (the server's `USER_EDITED` source) */
  readonly edited: Signal<ReadonlySet<SlotKey>>;
  readonly completeness: Signal<number>;
  /** seconds since the voice call connected (the topbar timer) */
  readonly elapsed: Signal<number>;
  /**
   * The call's cap as the server minted it (`max_duration_seconds`: 480 FREE / 435 RETRY / 465 BONUS); `null` before a voice session
   * has started. The timer's limit and the wrap-up warning (`wrapUpAt`) follow it; nothing assumes 480.
   */
  readonly maxDuration: Signal<number | null>;
  /** the ephemeral capture toast (voice) */
  readonly toast: Signal<string | null>;
  /** the 12 s silence hint (voice, listening) */
  readonly silent: Signal<boolean>;
  /** the review is still reading the profile the voice call produced */
  readonly reading: Signal<boolean>;
  /** The audio-save switch (QA audio, 30 days). Changed only through `setStoreAudio`. */
  readonly storeAudio: ReadonlySignal<boolean>;
  /**
   * R4b M-12: the ONE disclosure decision. The banner on screen and the `startVoice` request (its hash and `store_audio`) both read it, so
   * they can never name different texts.
   */
  readonly disclosureKey: ReadonlySignal<DisclosureKey>;
  /** The profile's residency: `unknown` until it has loaded (no switch, no voice start); UZ never binds the QA-audio banner. */
  readonly setResidency: (residency: 'uz' | 'other') => void;
  /** Flips the switch only before any session, with the residency known and not UZ; otherwise a no-op. */
  readonly setStoreAudio: (on: boolean) => void;
  /** Whether the switch may be drawn (residency loaded and not UZ). */
  readonly audioChoice: ReadonlySignal<boolean>;
  readonly matches: Signal<MatchPreview | null>;
  /** the last refused slot edit */
  readonly slotProblem: Signal<{ readonly key: SlotKey; readonly problem: FailureLike } | null>;
  readonly start: () => Promise<void>;
  readonly sendChat: (text: string) => Promise<void>;
  readonly toggleMute: () => void;
  readonly switchChannel: () => Promise<void>;
  readonly end: () => Promise<void>;
  readonly resume: () => void;
  readonly patch: (key: SlotKey, value: unknown) => Promise<boolean>;
  readonly complete: () => Promise<void>;
  readonly dismiss: () => void;
  readonly dispose: () => void;
}

/** The mockup's wrap-up warning ("Under 90 seconds left") opens this many seconds before the call's cap. */
export const WRAP_UP_LEAD_SECONDS = 90;

/** When the wrap-up warning opens for a call capped at `maxDuration` seconds; never for an unknown cap. */
export function wrapUpAt(maxDuration: number | null): number {
  return maxDuration === null ? Number.POSITIVE_INFINITY : Math.max(0, maxDuration - WRAP_UP_LEAD_SECONDS);
}

const POLL_MS = 3000;
const REVIEW_POLL_MS = 90_000;
const SILENCE_MS = 12_000;
const TOAST_MS = 2300;

/** A build or device without a voice client is told apart from a server refusal by this code (both offer silent chat). */
const VOICE_UNAVAILABLE: FailureLike = { status: 503, code: 'VOICE_UNAVAILABLE' };

const problemOf = (failure: unknown): FailureLike =>
  failure instanceof VendorStepError ? { kind: 'network' } : failureView(failure);

export function createIntakeController(
  deps: IntakeDeps,
  channel: Channel,
  voiceOff = false,
): IntakeController {
  const pollMs = deps.pollMs ?? POLL_MS;
  const reviewPollMs = deps.reviewPollMs ?? REVIEW_POLL_MS;
  const state = signal<IntakeState>(initialState(channel, voiceOff));
  const slots = signal<SlotMap>({});
  const edited = signal<ReadonlySet<SlotKey>>(new Set());
  const completeness = signal(0);
  const elapsed = signal(0);
  const maxDuration = signal<number | null>(null);
  const toast = signal<string | null>(null);
  const silent = signal(false);
  const reading = signal(false);
  const storeAudio = signal(false);
  const residency = signal<'unknown' | 'uz' | 'other'>('unknown');
  const audioChoice = computed(() => residency.value === 'other');
  const disclosureKey = computed<DisclosureKey>(() =>
    state.value.channel === 'chat'
      ? 'intake.chat.ai_banner'
      : storeAudio.value && residency.value === 'other'
        ? 'intake.voice.qa_audio_banner'
        : 'intake.voice.ai_banner',
  );
  const matches = signal<MatchPreview | null>(null);
  const slotProblem = signal<{ readonly key: SlotKey; readonly problem: FailureLike } | null>(null);

  let call: VoiceCall | null = null;
  let switching = false;
  let disposed = false;
  let clock: ReturnType<typeof setInterval> | undefined;
  let poller: ReturnType<typeof setInterval> | undefined;
  let pollUntil = 0;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let tracked: string | null = null;

  const send = (event: IntakeEvent): IntakeState => {
    state.value = reduce(state.value, event);
    return state.value;
  };

  /** The server's slot list replaces the local view (never merged with a guess). */
  function adopt(view: {
    readonly current_slots: readonly { key: SlotKey; value: unknown; source: string }[];
    readonly completeness_pct?: number;
  }): readonly SlotKey[] {
    const before = slots.value;
    const next: SlotMap = {};
    const mine = new Set<SlotKey>();
    for (const slot of view.current_slots) {
      next[slot.key] = slot.value;
      if (slot.source === 'USER_EDITED') mine.add(slot.key);
    }
    slots.value = next;
    edited.value = mine;
    if (view.completeness_pct !== undefined) completeness.value = view.completeness_pct;
    return view.current_slots
      .filter((s) => JSON.stringify(before[s.key]) !== JSON.stringify(s.value))
      .map((s) => s.key);
  }

  function showToast(keys: readonly SlotKey[]): void {
    if (keys.length === 0) return;
    clearTimeout(toastTimer);
    toast.value = keys.map(deps.label).join(' · ');
    toastTimer = setTimeout(() => (toast.value = null), TOAST_MS);
  }

  function armSilence(): void {
    clearTimeout(silenceTimer);
    silent.value = false;
    const s = state.value;
    if (s.channel !== 'voice' || s.phase !== 'live' || s.orb !== 'listening' || s.muted) return;
    silenceTimer = setTimeout(() => {
      const now = state.value;
      if (now.phase === 'live' && now.orb === 'listening' && !now.muted) silent.value = true;
    }, SILENCE_MS);
  }

  function stopClock(): void {
    clearInterval(clock);
    clock = undefined;
  }

  function stopPolling(): void {
    clearInterval(poller);
    poller = undefined;
    reading.value = false;
  }

  /** Reads `GET /intake/sessions/:id` every `pollMs` until `until` (ms since epoch) or a stop. */
  function poll(until: number): void {
    pollUntil = until;
    if (poller !== undefined) return;
    poller = setInterval(() => {
      const id = state.value.sessionId;
      if (id === null || disposed || Date.now() > pollUntil) {
        stopPolling();
        return;
      }
      deps.api.readSession(id).then(
        (view) => {
          if (disposed || state.value.sessionId !== id) return;
          const changed = adopt(view);
          if (isLive(state.value)) showToast(changed);
        },
        // a missed read is retried on the next tick; the screen keeps the last answer
        () => undefined,
      );
    }, pollMs);
  }

  function trackOnce(sessionId: string, mode: Channel): void {
    if (tracked === sessionId) return;
    tracked = sessionId;
    deps.track(mode);
  }

  function onVoice(event: VoiceEvent): void {
    if (disposed) return;
    switch (event.type) {
      case 'connected':
        send({ type: 'VOICE_CONNECTED' });
        elapsed.value = 0;
        stopClock();
        clock = setInterval(() => (elapsed.value += 1), 1000);
        poll(Number.POSITIVE_INFINITY);
        break;
      case 'mode':
        send({ type: 'VOICE_MODE', mode: event.mode });
        break;
      case 'message':
        send({ type: 'VOICE_MESSAGE', source: event.source, text: event.text });
        break;
      case 'reconnecting':
        send({ type: 'VOICE_RECONNECTING' });
        break;
      case 'reconnected':
        send({ type: 'VOICE_RECONNECTED' });
        break;
      case 'ended':
        call = null;
        stopClock();
        stopPolling();
        send({ type: 'VOICE_ENDED', by: event.by });
        if (switching) {
          switching = false;
          send({ type: 'SWITCH_CHANNEL' });
        } else if (state.value.phase === 'ended') void readProfile(true);
        break;
    }
    armSilence();
  }

  /** After the conversation: the profile as the server holds it, then the review (voice keeps reading while the post-call lands). */
  async function readProfile(voice: boolean): Promise<void> {
    const id = state.value.sessionId;
    if (id === null) return;
    try {
      adopt(await deps.api.readSession(id));
    } catch {
      // the review still opens: it shows what was read live and keeps reading
    }
    if (disposed) return;
    send({ type: 'PROFILE_READY' });
    if (voice) {
      reading.value = true;
      poll(Date.now() + reviewPollMs);
    }
  }

  async function captcha(): Promise<string> {
    const vendors = await deps.vendors();
    return vendors.captcha.token(deps.captchaHost(), deps.locale(), 'intake_session');
  }

  async function startVoice(): Promise<void> {
    // the disclosure depends on the residency (UZ never binds QA audio): no voice session before the profile has loaded
    if (residency.value === 'unknown') return;
    send({ type: 'START' });
    if (state.value.phase !== 'mic') return;
    if ((await deps.microphone()) === 'blocked') {
      send({ type: 'MIC_BLOCKED' });
      return;
    }
    // the voice client is loaded before the session is minted: a build or device without it never spends the free call
    let port;
    try {
      port = await (await deps.vendors()).voice();
    } catch {
      send({ type: 'MIC_GRANTED' });
      send({ type: 'START_FAILED', problem: VOICE_UNAVAILABLE, voiceRefused: true });
      return;
    }
    send({ type: 'MIC_GRANTED' });
    let started: Api.StartedVoice;
    try {
      started = await deps.api.startVoice({
        locale: deps.locale(),
        disclosure:
          disclosureKey.value === 'intake.voice.qa_audio_banner'
            ? 'intake.voice.qa_audio_banner'
            : 'intake.voice.ai_banner',
        turnstile: await captcha(),
      });
    } catch (failure) {
      const problem = problemOf(failure);
      send({ type: 'START_FAILED', problem, voiceRefused: voiceRefused(problem) });
      return;
    }
    if (disposed) return;
    send({ type: 'SESSION_STARTED', sessionId: started.session_id });
    maxDuration.value = started.max_duration_seconds;
    trackOnce(started.session_id, 'voice');
    // an idempotent replay answers without the single-use token: nothing to connect with, the call is over (never re-minted here)
    if (!('conversation_token' in started)) {
      onVoice({ type: 'ended', by: 'error' });
      return;
    }
    try {
      call = await port.start(started.conversation_token, onVoice, {
        locale: deps.locale(),
        greeting: deps.greeting(),
        region: started.voice_region,
      });
      if (disposed) void call.end();
    } catch {
      onVoice({ type: 'ended', by: 'error' });
    }
  }

  async function turn(sessionId: string, text: string): Promise<void> {
    try {
      const answer = await deps.api.chatTurn(sessionId, text);
      if (disposed) return;
      adopt(answer);
      send({
        type: 'CHAT_REPLY',
        reply: answer.reply,
        withheld: answer.reply === null && answer.reply_withheld !== null,
        captured: answer.slot_patches.flatMap((p) => (isSlotKey(p.key) ? [deps.label(p.key)] : [])),
      });
    } catch (failure) {
      send({ type: 'CHAT_FAILED', problem: problemOf(failure) });
    }
  }

  async function sendChat(text: string): Promise<void> {
    const before = state.value;
    const after = send({ type: 'CHAT_SEND', text });
    if (after === before) return;
    if (after.phase === 'thinking' && after.sessionId !== null) {
      await turn(after.sessionId, text.trim());
      return;
    }
    if (after.phase !== 'starting') return;
    let started: Api.StartedChat;
    try {
      started = await deps.api.startChat({ locale: deps.locale(), turnstile: await captcha() });
    } catch (failure) {
      const problem = problemOf(failure);
      send({ type: 'START_FAILED', problem, voiceRefused: false });
      return;
    }
    if (disposed) return;
    const pending = state.value.pending;
    send({ type: 'SESSION_STARTED', sessionId: started.session_id, opening: started.opening_line });
    trackOnce(started.session_id, 'chat');
    if (pending !== null) await turn(started.session_id, pending);
  }

  return {
    state,
    slots,
    edited,
    completeness,
    elapsed,
    maxDuration,
    toast,
    silent,
    reading,
    storeAudio,
    disclosureKey,
    audioChoice,
    setResidency(next) {
      residency.value = next;
      if (next === 'uz') storeAudio.value = false;
    },
    setStoreAudio(on) {
      const s = state.value;
      if (!audioChoice.value || s.sessionId !== null || s.phase !== 'idle') return;
      storeAudio.value = on;
    },
    matches,
    slotProblem,
    start: () => (state.value.channel === 'voice' ? startVoice() : Promise.resolve()),
    sendChat,
    toggleMute() {
      const s = send({ type: 'TOGGLE_MUTE' });
      call?.setMuted(s.muted);
      armSilence();
    },
    async switchChannel() {
      const s = state.value;
      const voiceRunning = s.sessionChannel === 'voice' && (s.phase === 'connecting' || isLive(s));
      if (voiceRunning && call !== null) {
        // the call is ended first; what it captured stays on the server, and the person continues in chat
        switching = true;
        await call.end();
        return;
      }
      send({ type: 'SWITCH_CHANNEL' });
      armSilence();
    },
    async end() {
      const s = state.value;
      if (s.sessionChannel === 'voice' && call !== null) {
        await call.end();
        return;
      }
      const after = send({ type: 'END' });
      if (after.phase === 'ended') await readProfile(false);
    },
    resume() {
      send({ type: 'RESUME' });
    },
    async patch(key, value) {
      const id = state.value.sessionId;
      if (id === null) return false;
      slotProblem.value = null;
      try {
        adopt(await deps.api.patchSlot(id, key, value));
        return true;
      } catch (failure) {
        slotProblem.value = { key, problem: problemOf(failure) };
        return false;
      }
    },
    async complete() {
      const id = state.value.sessionId;
      if (id === null || send({ type: 'COMPLETE' }).phase !== 'completing') return;
      let count: number;
      try {
        count = (await deps.api.complete(id)).match_count;
      } catch (failure) {
        send({ type: 'COMPLETE_FAILED', problem: problemOf(failure) });
        return;
      }
      stopPolling();
      let rows: readonly Api.MatchRow[] = [];
      try {
        rows = (await deps.api.listMatches()).matches;
      } catch {
        // the completion stands (matches are persisted server-side); the preview is simply not drawn
      }
      matches.value = { count, rows };
      send({ type: 'COMPLETED' });
    },
    dismiss() {
      send({ type: 'DISMISS' });
    },
    dispose() {
      disposed = true;
      stopClock();
      stopPolling();
      clearTimeout(silenceTimer);
      clearTimeout(toastTimer);
      if (call !== null) void call.end();
      call = null;
    },
  };
}
