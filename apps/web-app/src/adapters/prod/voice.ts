import { Conversation } from '@elevenlabs/client';
import audioConcatProcessor from '@elevenlabs/client/worklets/audioConcatProcessor.js?url';
import rawAudioProcessor from '@elevenlabs/client/worklets/rawAudioProcessor.js?url';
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
 * residency (then `serverLocation` below must match the server's ELEVENLABS_BASE_URL; the start response does not say which: CONTRACT_GAP).
 * [ASSUMPTION, not runnable in T7: needs a live agent and token; the local build uses adapters/local/voice.tsx.]
 */
export const prodVoice: VoiceClientPort = {
  async start(conversationToken, onEvent) {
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
