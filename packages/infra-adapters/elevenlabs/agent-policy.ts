import { canonicalJson, sha256Hex } from '@prometheus/kernel';
import {
  VoiceVendorError,
  type VoiceAgentPolicy,
  type VoiceAgentProfileName,
  type VoiceCallVariant,
} from '@prometheus/infra-ports';
import { bodyPath } from './conversation-body.js';

/**
 * Pure evaluator of the six fixed ElevenLabs agents (ENG-T4 §0.3 Item 4 + Q2), shared by the prod adapter and the
 * local fake so both apply the same rules to the vendor's agent bodies (`GET /v1/convai/agents/{id}`). Voice may
 * start only when ALL of these hold; any violation throws `VoiceVendorError` (=> 503 VOICE_UNAVAILABLE, voice only):
 *  (a) the 6 agent ids are distinct (so NO_AUDIO and QA_AUDIO_30D are disjoint);
 *  (b) NO_AUDIO agents: `record_voice === false`; QA_AUDIO_30D agents: `record_voice === true`, `retention_days === 30`;
 *  (c) agent LLM on the <= $0.15 allowlist, `max_tokens <= 250`, burst (overflow) calls disabled;
 *  (d) the normalised template (prompt + first message + tools + turn / silence config) hashes identically on all 6;
 *  plus the T3 rules: per-variant duration cap and every client override disabled.
 * [ASSUMPTION] vendor field paths below; they are T8 live-verification items (ENG-01 T8 gates).
 */
export type AgentBodies = Readonly<
  Record<
    VoiceAgentProfileName,
    Readonly<Record<VoiceCallVariant, { readonly id: string; readonly body: unknown }>>
  >
>;

const PROFILES: readonly VoiceAgentProfileName[] = ['NO_AUDIO', 'QA_AUDIO_30D'];
const VARIANTS: readonly VoiceCallVariant[] = ['FREE', 'RETRY', 'BONUS'];

/** True when any client override switch in the agent's platform settings is enabled. */
export function anyOverrideEnabled(node: unknown): boolean {
  if (node === true) return true;
  if (typeof node !== 'object' || node === null) return false;
  return Object.values(node).some((v) => anyOverrideEnabled(v));
}

/** Normalised template hash: what must be identical across the six clones (per-agent knobs excluded). */
export function agentTemplateHash(body: unknown): string {
  const prompt = (k: string) => bodyPath(body, 'conversation_config', 'agent', 'prompt', k);
  return sha256Hex(
    canonicalJson({
      prompt: prompt('prompt') ?? null,
      llm: prompt('llm') ?? null,
      tools: prompt('tools') ?? prompt('tool_ids') ?? null,
      first_message: bodyPath(body, 'conversation_config', 'agent', 'first_message') ?? null,
      turn: bodyPath(body, 'conversation_config', 'turn') ?? null,
    }),
  );
}

function fail(profile: string, variant: string, what: string): never {
  throw new VoiceVendorError(`${profile}/${variant} agent ${what}`);
}

export function assertAgentPolicy(agents: AgentBodies, policy: VoiceAgentPolicy): void {
  const ids = PROFILES.flatMap((p) => VARIANTS.map((v) => agents[p][v].id));
  if (new Set(ids).size !== ids.length) throw new VoiceVendorError('the 6 voice agent ids are not distinct');
  let template: string | undefined;
  for (const profile of PROFILES) {
    for (const variant of VARIANTS) {
      const { body } = agents[profile][variant];
      const max = bodyPath(body, 'conversation_config', 'conversation', 'max_duration_seconds');
      const limit = policy.maxSecondsByVariant[variant];
      if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0 || max > limit) {
        fail(profile, variant, `max duration must be <= ${limit} s`);
      }
      if (anyOverrideEnabled(bodyPath(body, 'platform_settings', 'overrides'))) {
        fail(profile, variant, 'allows client overrides');
      }
      const recordVoice = bodyPath(body, 'platform_settings', 'privacy', 'record_voice');
      const retention = bodyPath(body, 'platform_settings', 'privacy', 'retention_days');
      if (profile === 'NO_AUDIO' && recordVoice !== false) fail(profile, variant, 'must not record voice');
      if (profile === 'QA_AUDIO_30D' && (recordVoice !== true || retention !== 30)) {
        fail(profile, variant, 'must record voice with 30-day retention');
      }
      const llm = bodyPath(body, 'conversation_config', 'agent', 'prompt', 'llm');
      if (typeof llm !== 'string' || !policy.llmAllowlist.includes(llm)) {
        fail(profile, variant, 'LLM is not on the voice LLM allowlist');
      }
      const maxTokens = bodyPath(body, 'conversation_config', 'agent', 'prompt', 'max_tokens');
      if (typeof maxTokens !== 'number' || maxTokens <= 0 || maxTokens > policy.maxLlmTokens) {
        fail(profile, variant, `LLM max_tokens must be <= ${policy.maxLlmTokens}`);
      }
      if (bodyPath(body, 'platform_settings', 'call_limits', 'bursting_enabled') !== false) {
        fail(profile, variant, 'must disable burst calls');
      }
      const hash = agentTemplateHash(body);
      if (template === undefined) template = hash;
      else if (hash !== template) fail(profile, variant, 'template drifted from the other clones');
    }
  }
}
