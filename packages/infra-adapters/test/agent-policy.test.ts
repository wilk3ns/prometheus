import { describe, expect, it } from 'vitest';
import type { VoiceAgentProfileName, VoiceCallVariant } from '@prometheus/infra-ports';
import { assertAgentPolicy, type AgentBodies } from '../elevenlabs/index.js';
import { VoiceAgentFake } from '../local/index.js';

/**
 * [T4-G8][Item4][Q2] Six-agent policy check (ENG-T4 §0.3 Item 4 a-d + Q2 allowlist), the pure evaluator shared by the
 * prod ElevenLabs adapter and the local fake. Any violation makes voice unavailable (503 VOICE_UNAVAILABLE).
 */
const POLICY = {
  maxSecondsByVariant: { FREE: 480, RETRY: 435, BONUS: 465 },
  llmAllowlist: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gpt-4.1-mini', 'gpt-4o-mini'],
  maxLlmTokens: 250,
} as const;
const SECONDS = { FREE: 480, RETRY: 435, BONUS: 465 } as const;

type Body = Record<string, Record<string, unknown>>;

function body(profile: VoiceAgentProfileName, variant: VoiceCallVariant): Body {
  return {
    conversation_config: {
      agent: {
        first_message: 'Hi',
        prompt: { prompt: 'intake', llm: 'gpt-4o-mini', max_tokens: 250, tools: [] },
      },
      conversation: { max_duration_seconds: SECONDS[variant] },
      turn: { turn_timeout: 7, silence_end_call_timeout: 20 },
    },
    platform_settings: {
      overrides: {},
      privacy: profile === 'NO_AUDIO' ? { record_voice: false } : { record_voice: true, retention_days: 30 },
      call_limits: { bursting_enabled: false },
    },
  };
}

function agents(mutate?: (p: VoiceAgentProfileName, v: VoiceCallVariant, b: Body) => void): AgentBodies {
  const make = (p: VoiceAgentProfileName) => {
    const one = (v: VoiceCallVariant) => {
      const b = body(p, v);
      mutate?.(p, v, b);
      return { id: `${p}-${v}`, body: b };
    };
    return { FREE: one('FREE'), RETRY: one('RETRY'), BONUS: one('BONUS') };
  };
  return { NO_AUDIO: make('NO_AUDIO'), QA_AUDIO_30D: make('QA_AUDIO_30D') };
}

describe('[T4-G8][Item4][Q2] six-agent policy (distinct ids, record_voice, LLM allowlist, template parity)', () => {
  it('accepts six compliant, distinct clones', () => {
    expect(() => assertAgentPolicy(agents(), POLICY)).not.toThrow();
  });

  it('(a) refuses duplicate agent ids (NO_AUDIO / QA_AUDIO_30D sets not disjoint)', () => {
    const a = agents();
    const dup: AgentBodies = {
      ...a,
      QA_AUDIO_30D: { ...a.QA_AUDIO_30D, FREE: { ...a.QA_AUDIO_30D.FREE, id: 'NO_AUDIO-FREE' } },
    };
    expect(() => assertAgentPolicy(dup, POLICY)).toThrow(/not distinct/);
  });

  it('(b) NO_AUDIO must never record voice; QA_AUDIO_30D must record with 30-day retention', () => {
    expect(() =>
      assertAgentPolicy(
        agents((p, v, b) => {
          if (p === 'NO_AUDIO' && v === 'BONUS')
            b['platform_settings'] = { ...b['platform_settings'], privacy: { record_voice: true } };
        }),
        POLICY,
      ),
    ).toThrow(/NO_AUDIO\/BONUS agent must not record voice/);
    expect(() =>
      assertAgentPolicy(
        agents((p, v, b) => {
          if (p === 'QA_AUDIO_30D' && v === 'FREE')
            b['platform_settings'] = {
              ...b['platform_settings'],
              privacy: { record_voice: true, retention_days: 90 },
            };
        }),
        POLICY,
      ),
    ).toThrow(/30-day retention/);
  });

  it('(c) LLM must be allowlisted with max_tokens <= 250 and burst calls off', () => {
    const prompt = (patch: Record<string, unknown>) =>
      agents((p, v, b) => {
        if (p === 'NO_AUDIO' && v === 'FREE') {
          const agent = b['conversation_config']?.['agent'] as Record<string, Record<string, unknown>>;
          agent['prompt'] = { ...agent['prompt'], ...patch };
        }
      });
    expect(() => assertAgentPolicy(prompt({ llm: 'gpt-4o' }), POLICY)).toThrow(/allowlist/);
    expect(() => assertAgentPolicy(prompt({ max_tokens: 1000 }), POLICY)).toThrow(/max_tokens/);
    expect(() =>
      assertAgentPolicy(
        agents((p, v, b) => {
          if (p === 'QA_AUDIO_30D' && v === 'RETRY')
            b['platform_settings'] = { ...b['platform_settings'], call_limits: { bursting_enabled: true } };
        }),
        POLICY,
      ),
    ).toThrow(/burst/);
  });

  it('(d) a prompt / tools / turn drift on any clone is refused', () => {
    expect(() =>
      assertAgentPolicy(
        agents((p, v, b) => {
          if (p === 'QA_AUDIO_30D' && v === 'BONUS')
            b['conversation_config'] = { ...b['conversation_config'], turn: { turn_timeout: 30 } };
        }),
        POLICY,
      ),
    ).toThrow(/template drifted/);
  });

  it('the local fake applies the same rules (patchAgent, collapseAgentIds)', async () => {
    const fake = new VoiceAgentFake('s');
    await expect(fake.verifyServerSidePolicy(POLICY)).resolves.toBeUndefined();
    fake.patchAgent('NO_AUDIO', 'FREE', (b) => {
      (b['platform_settings'] as Record<string, unknown>)['privacy'] = { record_voice: true };
    });
    await expect(fake.verifyServerSidePolicy(POLICY)).rejects.toThrow(/must not record voice/);
    fake.patchAgent('NO_AUDIO', 'FREE', undefined);
    fake.collapseAgentIds('same');
    await expect(fake.verifyServerSidePolicy(POLICY)).rejects.toThrow(/not distinct/);
  });
});
