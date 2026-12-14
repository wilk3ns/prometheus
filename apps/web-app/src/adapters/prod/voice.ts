import { Conversation } from '@elevenlabs/client';
import audioConcatProcessor from '@elevenlabs/client/worklets/audioConcatProcessor.js?url';
import rawAudioProcessor from '@elevenlabs/client/worklets/rawAudioProcessor.js?url';
import type { VoiceRegion } from '@prometheus/contracts';
import { VendorStepError, type VoiceCall, type VoiceClientPort, type VoiceEvent } from '../types';

/**
 * PRODUCTION VoiceClientPort (ADR-S-T7-12): `@elevenlabs/client` over WebRTC, connected ONLY with the conversation token the server minted
 * (`POST /intake/sessions`); no agent id, API key, prompt, dynamic variable or override ever leaves the server (the agent config is
 * server-owned; the SDK's `overrides` are never passed). This module is its own chunk, loaded when a voice call starts.
 *
 * CSP (script-src 'self'): the SDK's AudioWorklet modules are served from this origin (`workletPaths`, emitted by Vite as hashed assets),
 * never as blob:/data: URLs. The WebRTC path does not load libsamplerate (the SDK's CDN fallback is WebSocket-only).
 * Vendor origins the prod CSP must allow (reported to builder; deploy/edge/matrix.mjs is not this lane): connect-src
 * `wss://livekit.rtc.elevenlabs.io` and `https://livekit.rtc.elevenlabs.io` (LiveKit signalling + its validate fallback), alongside the
 * listed `https://api.elevenlabs.io` / `wss://api.elevenlabs.io`; the `*.eu.residency.elevenlabs.io` pair instead if the workspace is EU
 * residency. Which set is chosen by the server's `voice_region` (ADR-S-T7-24) through `VOICE_HOSTS` below.
 * [ASSUMPTION, not runnable in T7: needs a live agent and token; the local build uses adapters/local/voice.ts.]
 *
 * ADR-S-T7-24 (zero storage): livekit-client ships `loglevel` INLINED in its dist (no `import 'loglevel'`), so a resolve.alias to a RAM
 * shim cannot reach it; the M-B2 probe confirmed it (alias added -> identical chunk, `client-storage` still flagged). Wiring stays held
 * in adapters/prod/vendors.ts until builder's exact-signature exemption lands. This module never imports or calls `setLogLevel` (the
 * only path that writes `loglevel:*` to localStorage / document.cookie).
 *
 * T8 PROD-ADAPTER CHECKLIST (voice): (1) builder exemption or another route clears `client-storage`, then enable the one-line switch;
 * (2) runtime guard on the real app. origin with this adapter: localStorage / sessionStorage / cookies / IndexedDB unchanged after a call,
 * failing control with an injected `loglevel:livekit` key; (3) mic prompt -> connect -> speak -> end on Chrome, Safari iOS, Android;
 * (4) CSP: no violation with the connect-src set of the chosen voice_region; (5) NO_AUDIO calls leave no recording (post-call check).
 */
/**
 * ADR-S-T7-24: the server's `voice_region` selects one of two FIXED host pairs (the same sets deploy/edge/matrix.mjs `VOICE_CONNECT` puts
 * in the app. CSP); a region the build does not know is refused, never turned into a URL. `origin` is the API host the SDK would use for
 * a token fetch (unused with a server-minted conversation token, pinned anyway), `livekitUrl` the WebRTC signalling host.
 */
export const VOICE_HOSTS: Readonly<
  Record<VoiceRegion, { readonly origin: string; readonly livekitUrl: string }>
> = {
  GLOBAL: { origin: 'wss://api.elevenlabs.io', livekitUrl: 'wss://livekit.rtc.elevenlabs.io' },
  EU: {
    origin: 'wss://api.eu.residency.elevenlabs.io',
    livekitUrl: 'wss://livekit.rtc.eu.residency.elevenlabs.io',
  },
};

export const prodVoice: VoiceClientPort = {
  async start(conversationToken, onEvent, { region }) {
    const hosts = Object.hasOwn(VOICE_HOSTS, region) ? VOICE_HOSTS[region] : undefined;
    if (hosts === undefined) throw new VendorStepError('unavailable');
    let ended = false;
    let wasConnected = false;
    const emit = (event: VoiceEvent): void => {
      if (ended) return;
      if (event.type === 'ended') ended = true;
      onEvent(event);
    };
    let session: Awaited<ReturnType<typeof Conversation.startSession>>;
    try {
      session = await Conversation.startSession({
        conversationToken,
        connectionType: 'webrtc',
        origin: hosts.origin,
        livekitUrl: hosts.livekitUrl,
        workletPaths: { rawAudioProcessor, audioConcatProcessor },
        onConnect: () => {
          wasConnected = true;
          emit({ type: 'connected' });
        },
        onModeChange: ({ mode }) => emit({ type: 'mode', mode }),
        onMessage: ({ message, source }) => {
          if (message.trim() !== '') emit({ type: 'message', source, text: message });
        },
        onStatusChange: ({ status }) => {
          // a connected conversation that drops back to connecting is the transport re-establishing itself
          if (status === 'connecting' && wasConnected) emit({ type: 'reconnecting' });
          if (status === 'connected' && wasConnected) emit({ type: 'reconnected' });
        },
        onDisconnect: (details) => emit({ type: 'ended', by: details.reason }),
        // a vendor error message is developer text in English: it is never shown, only the state changes
        onError: () => emit({ type: 'ended', by: 'error' }),
      });
    } catch {
      throw new VendorStepError('unavailable');
    }
    const call: VoiceCall = {
      setMuted: (muted) => session.setMicMuted(muted),
      end: async () => {
        if (!ended) {
          ended = true;
          onEvent({ type: 'ended', by: 'user' });
        }
        await session.endSession();
      },
    };
    return call;
  },
};
