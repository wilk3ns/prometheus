import {
  VoiceVendorError,
  type ConversationFacts,
  type ConversationSummary,
  type MintRequest,
  type MintedConversation,
  type VoiceAgentPort,
  type VoiceAgentProfileName,
} from '@prometheus/infra-ports';
import { verifyPostCallSignature } from './signature.js';

/**
 * ElevenLabs Agents Standard REST adapter (prod). Two agents: `NO_AUDIO` (audio retention disabled) and
 * `QA_AUDIO_30D` (30-day retention).
 *
 * [ASSUMPTION] Endpoint and field shapes follow the public ElevenLabs Conversational AI API and must be confirmed
 * against the vendor docs before T8:
 *  - GET    /v1/convai/conversation/token?agent_id=&participant_name=<correlationId>  -> { token }
 *  - GET    /v1/convai/conversations/{id}  -> { has_audio, user_id | metadata.participant_name,
 *                                               metadata.call_duration_secs, metadata.charging.llm_price } | 404
 *  - GET    /v1/convai/conversations?agent_id=&call_start_after_unix=&call_start_before_unix=  -> { conversations }
 *  - DELETE /v1/convai/conversations/{id}  -> 2xx | 404 (already gone)
 *  - GET    /v1/convai/agents/{id}  -> conversation_config.conversation.max_duration_seconds,
 *                                      platform_settings.overrides (client overrides must all be disabled)
 * The duration cap is enforced by the vendor at AGENT level (<= 480 s, asserted by `verifyServerSidePolicy`); the
 * client receives only the token, never dynamic variables or overrides.
 */
export interface ElevenLabsOptions {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly agentIds: Readonly<Record<VoiceAgentProfileName, string>>;
  readonly webhookSecret: string;
  readonly timeoutMs?: number;
}

export const AGENT_MAX_DURATION_SECONDS = 480;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function path(root: unknown, ...keys: string[]): unknown {
  let node = root;
  for (const k of keys) {
    if (!isRecord(node)) return undefined;
    node = node[k];
  }
  return node;
}

/** True when any client override switch in the agent's platform settings is enabled. */
function anyOverrideEnabled(node: unknown): boolean {
  if (node === true) return true;
  if (!isRecord(node)) return false;
  return Object.values(node).some((v) => anyOverrideEnabled(v));
}

export class ElevenLabsVoiceAgent implements VoiceAgentPort {
  readonly ledgerProvider = 'elevenlabs';
  readonly ledgerFamily = 'elevenlabs' as const;

  constructor(private readonly options: ElevenLabsOptions) {
    if (!options.baseUrl.startsWith('https://')) throw new RangeError('ElevenLabs base URL must be https');
  }

  private async call(method: 'GET' | 'DELETE', route: string): Promise<Response> {
    try {
      return await fetch(new URL(route, this.options.baseUrl), {
        method,
        headers: { 'xi-api-key': this.options.apiKey },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
      });
    } catch (error) {
      throw new VoiceVendorError(
        `ElevenLabs unreachable (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
  }

  private async json(res: Response, what: string): Promise<unknown> {
    if (!res.ok) throw new VoiceVendorError(`${what} failed (HTTP ${res.status})`);
    const body: unknown = await res.json().catch(() => null);
    if (body === null) throw new VoiceVendorError(`${what} returned an unexpected body`);
    return body;
  }

  async verifyServerSidePolicy(): Promise<void> {
    for (const [profile, agent] of Object.entries(this.options.agentIds)) {
      const body = await this.json(
        await this.call('GET', `/v1/convai/agents/${encodeURIComponent(agent)}`),
        'agent lookup',
      );
      const max = path(body, 'conversation_config', 'conversation', 'max_duration_seconds');
      if (typeof max !== 'number' || max > AGENT_MAX_DURATION_SECONDS) {
        throw new VoiceVendorError(
          `${profile} agent max duration must be <= ${AGENT_MAX_DURATION_SECONDS} s`,
        );
      }
      if (anyOverrideEnabled(path(body, 'platform_settings', 'overrides'))) {
        throw new VoiceVendorError(`${profile} agent allows client overrides`);
      }
    }
  }

  async mintConversationToken(request: MintRequest): Promise<MintedConversation> {
    const agent = this.options.agentIds[request.profile];
    const query = new URLSearchParams({ agent_id: agent, participant_name: request.correlationId });
    const body = await this.json(
      await this.call('GET', `/v1/convai/conversation/token?${query.toString()}`),
      'token mint',
    );
    const token = path(body, 'token');
    if (typeof token !== 'string' || token === '') throw new VoiceVendorError('token mint returned no token');
    return { conversationToken: token };
  }

  async getConversationFacts(conversationId: string): Promise<ConversationFacts> {
    const res = await this.call('GET', `/v1/convai/conversations/${encodeURIComponent(conversationId)}`);
    if (res.status === 404) {
      return {
        found: false,
        hasAudio: false,
        llmCostUsd: undefined,
        correlationId: undefined,
        durationSeconds: undefined,
      };
    }
    const body = await this.json(res, 'conversation lookup');
    const hasAudio = path(body, 'has_audio');
    const llm = path(body, 'metadata', 'charging', 'llm_price');
    const duration = path(body, 'metadata', 'call_duration_secs');
    const correlation = path(body, 'user_id') ?? path(body, 'metadata', 'participant_name');
    return {
      found: true,
      // an unknown audio state counts as PRESENT (fail closed for the NO_AUDIO verification)
      hasAudio: typeof hasAudio === 'boolean' ? hasAudio : true,
      llmCostUsd: typeof llm === 'number' && llm >= 0 ? llm : undefined,
      correlationId: typeof correlation === 'string' ? correlation : undefined,
      durationSeconds: typeof duration === 'number' && duration >= 0 ? duration : undefined,
    };
  }

  async listConversations(query: {
    profile: VoiceAgentProfileName;
    startedAfter: Date;
    startedBefore: Date;
  }): Promise<ConversationSummary[]> {
    const params = new URLSearchParams({
      agent_id: this.options.agentIds[query.profile],
      call_start_after_unix: String(Math.floor(query.startedAfter.getTime() / 1000)),
      call_start_before_unix: String(Math.ceil(query.startedBefore.getTime() / 1000)),
      page_size: '100',
    });
    const body = await this.json(
      await this.call('GET', `/v1/convai/conversations?${params.toString()}`),
      'conversation list',
    );
    const list = path(body, 'conversations');
    if (!Array.isArray(list)) throw new VoiceVendorError('conversation list returned an unexpected body');
    const out: ConversationSummary[] = [];
    for (const item of list) {
      const id = path(item, 'conversation_id');
      if (typeof id !== 'string') continue;
      out.push({ conversationId: id, correlationId: (await this.getConversationFacts(id)).correlationId });
    }
    return out;
  }

  async deleteConversation(conversationId: string): Promise<void> {
    const res = await this.call('DELETE', `/v1/convai/conversations/${encodeURIComponent(conversationId)}`);
    if (!res.ok && res.status !== 404)
      throw new VoiceVendorError(`conversation delete failed (HTTP ${res.status})`);
  }

  verifyPostCallHmac(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean {
    return verifyPostCallSignature(this.options.webhookSecret, rawBody, signatureHeader, nowMs);
  }
}
