import { VendorStepError, type VoiceCall, type VoiceClientPort } from '../types';

/**
 * LOCAL STACK ONLY (ADR-S-T7-12): the VoiceClientPort stand-in of a `VITE_VENDOR_ADAPTERS=local` build. Core's local composition runs the
 * ElevenLabs stand-in in process (packages/infra-adapters local/voice-fake.ts): it mints `fake-token.<handle>` tokens, and the
 * conversation exists once its signed post-call webhook arrives (the journey sends it, as `pnpm e2e:seed` does). There is no media
 * server locally, so this stand-in plays the vendor's side deterministically: it accepts only a token shaped like the local fake's, reports
 * the connection, speaks the agent's configured opening line (COPY-U1 `intake.voice.opening_line`, handed in by the screen) and then
 * listens until the person ends the call. It invents no answer, no slot and no transcript of the person: what the profile holds comes
 * from core (`GET /intake/sessions/:id`), filled by the webhook.
 *
 * The marker keeps the fitness gate `local-in-prod` able to see this module in a minified bundle (no production build may contain it).
 */
export const LOCAL_VOICE_MARKER = 'adapters/local/voice';

const LOCAL_TOKEN = /^fake-token\.[0-9a-f]{32}$/;
/** How long the stand-in "speaks" its opening line before it listens (the orb's AI-speaking state is visible and testable). */
const OPENING_MS = 1800;

export const localVoice: VoiceClientPort = {
  start(conversationToken, onEvent, options) {
    if (!LOCAL_TOKEN.test(conversationToken)) return Promise.reject(new VendorStepError('unavailable'));
    let ended = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const later = (ms: number, work: () => void): void => {
      timers.push(
        setTimeout(() => {
          if (!ended) work();
        }, ms),
      );
    };
    later(120, () => {
      onEvent({ type: 'connected' });
      onEvent({ type: 'mode', mode: 'speaking' });
      onEvent({ type: 'message', source: 'ai', text: options.greeting });
      later(OPENING_MS, () => onEvent({ type: 'mode', mode: 'listening' }));
    });
    // the marker travels with the call object, so a minifier keeps it in the chunk (the fitness gate reads it)
    const call: VoiceCall & { readonly adapter: string } = {
      adapter: LOCAL_VOICE_MARKER,
      setMuted: () => undefined,
      end: () => {
        if (!ended) {
          ended = true;
          for (const timer of timers) clearTimeout(timer);
          onEvent({ type: 'ended', by: 'user' });
        }
        return Promise.resolve();
      },
    };
    return Promise.resolve(call);
  },
};
