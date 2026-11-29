import {
  VoiceVendorError,
  type ConversationFacts,
  type MintRequest,
  type MintedConversation,
  type VoiceAgentPort,
  type VoiceAgentProfileName,
} from '@prometheus/infra-ports';
import { verifyPostCallSignature } from './signature.js';

/**
 * ElevenLabs Agents Standard REST adapter (prod). Two agents: `NO_AUDIO` (audio retention disabled) and
 * `QA_AUDIO_30D` (30-day retention). [ASSUMPTION] endpoint shapes per the public ElevenLabs Conversational AI API:
 *  GET    /v1/convai/conversation/token?agent_id=   -> { token }
 *  GET    /v1/convai/conversations/{id}             -> { has_audio, metadata?.charging?.llm_price } | 404
 *  DELETE /v1/convai/conversations/{id}             -> 2xx | 404 (already gone)
 * The per-call duration cap and dynamic variables travel to the client SDK as session overrides.
 */
export interface ElevenLabsOptions {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly agentIds: Readonly<Record<VoiceAgentProfileName, string>>;
  readonly webhookSecret: string;
  readonly timeoutMs?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class ElevenLabsVoiceAgent implements VoiceAgentPort {
  readonly ledgerProvider = 'elevenlabs';
  readonly ledgerFamily = 'elevenlabs' as const;

  constructor(private readonly options: ElevenLabsOptions) {
    if (!options.baseUrl.startsWith('https://')) throw new RangeError('ElevenLabs base URL must be https');
  }

  private async call(method: 'GET' | 'DELETE', path: string): Promise<Response> {
    try {
      return await fetch(new URL(path, this.options.baseUrl), {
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

  async mintConversationToken(request: MintRequest): Promise<MintedConversation> {
    const agent = this.options.agentIds[request.profile];
    const res = await this.call('GET', `/v1/convai/conversation/token?agent_id=${encodeURIComponent(agent)}`);
    if (!res.ok) throw new VoiceVendorError(`token mint refused (HTTP ${res.status})`);
    const body: unknown = await res.json().catch(() => null);
    const token = isRecord(body) ? body['token'] : undefined;
    if (typeof token !== 'string' || token === '') throw new VoiceVendorError('token mint returned no token');
    return { conversationToken: token };
  }

  async getConversationFacts(conversationId: string): Promise<ConversationFacts> {
    const res = await this.call('GET', `/v1/convai/conversations/${encodeURIComponent(conversationId)}`);
    if (res.status === 404) return { found: false, hasAudio: false, llmCostUsd: undefined };
    if (!res.ok) throw new VoiceVendorError(`conversation lookup failed (HTTP ${res.status})`);
    const body: unknown = await res.json().catch(() => null);
    if (!isRecord(body)) throw new VoiceVendorError('conversation lookup returned an unexpected body');
    const hasAudio = body['has_audio'];
    const metadata = body['metadata'];
    const charging = isRecord(metadata) ? metadata['charging'] : undefined;
    const llm = isRecord(charging) ? charging['llm_price'] : undefined;
    return {
      found: true,
      // an unknown audio state counts as PRESENT (fail closed for the NO_AUDIO verification)
      hasAudio: typeof hasAudio === 'boolean' ? hasAudio : true,
      llmCostUsd: typeof llm === 'number' && llm >= 0 ? llm : undefined,
    };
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
