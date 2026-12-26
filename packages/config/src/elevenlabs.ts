import { z } from 'zod';
import { HttpsUrl } from './env-types.js';

/**
 * ElevenLabs Agents: one fixed-duration vendor agent per profile x call variant (T3 cycle-3 ruling: FREE 480 s, RETRY 435 s, BONUS 465 s). Shared by the
 * capability toggle (`VOICE=elevenlabs`) and the legacy production adapter loader.
 */
export const ElevenLabsEnvShape = {
  ELEVENLABS_BASE_URL: HttpsUrl.default('https://api.elevenlabs.io'),
  ELEVENLABS_AGENT_ID_NO_AUDIO: z.string().min(1),
  ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: z.string().min(1),
  ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: z.string().min(1),
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D: z.string().min(1),
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: z.string().min(1),
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: z.string().min(1),
};

export const ELEVENLABS_KEYS = Object.keys(ElevenLabsEnvShape);

export interface VoiceAgentVariantIds {
  readonly FREE: string;
  readonly RETRY: string;
  readonly BONUS: string;
}

export interface ElevenLabsSettings {
  readonly baseUrl: string;
  readonly agentIds: {
    readonly NO_AUDIO: VoiceAgentVariantIds;
    readonly QA_AUDIO_30D: VoiceAgentVariantIds;
  };
}

type ParsedElevenLabs = {
  readonly [K in keyof typeof ElevenLabsEnvShape]: z.output<(typeof ElevenLabsEnvShape)[K]>;
};

/**
 * T4 carry-in B3 / ENG-T4 section 0.3 Item 4(a): the six fixed agents are distinct, so NO_AUDIO and QA_AUDIO_30D are disjoint. Returns the settings and the
 * problems found (non-empty problems mean the settings must not be used).
 */
export function resolveElevenLabs(e: ParsedElevenLabs): {
  readonly settings: ElevenLabsSettings;
  readonly problems: string[];
} {
  const noAudio = [
    e.ELEVENLABS_AGENT_ID_NO_AUDIO,
    e.ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY,
    e.ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS,
  ];
  const qaAudio = [
    e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D,
    e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY,
    e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS,
  ];
  const problems: string[] = [];
  if (new Set([...noAudio, ...qaAudio]).size !== 6)
    problems.push('ELEVENLABS_AGENT_ID_*: the 6 agent ids must be distinct');
  if (noAudio.some((id) => qaAudio.includes(id)))
    problems.push('ELEVENLABS_AGENT_ID_*: NO_AUDIO and QA_AUDIO_30D agent sets must be disjoint');
  return {
    problems,
    settings: {
      baseUrl: e.ELEVENLABS_BASE_URL,
      agentIds: {
        NO_AUDIO: {
          FREE: e.ELEVENLABS_AGENT_ID_NO_AUDIO,
          RETRY: e.ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY,
          BONUS: e.ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS,
        },
        QA_AUDIO_30D: {
          FREE: e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D,
          RETRY: e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY,
          BONUS: e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS,
        },
      },
    },
  };
}
