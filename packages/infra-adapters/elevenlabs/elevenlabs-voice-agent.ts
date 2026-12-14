import {
  VoiceVendorError,
  type ConversationFacts,
  type ConversationSummary,
  type MintRequest,
  type MintedConversation,
  type VoiceAgentPort,
  type VoiceAgentPolicy,
  type VoiceAgentProfileName,
  type VoiceCallVariant,
  type VoiceRegionName,
} from '@prometheus/infra-ports';
import { assertAgentPolicy } from './agent-policy.js';
import { CONVERSATION_NOT_FOUND, bodyPath, parseConversationFacts } from './conversation-body.js';
import { verifyPostCallSignature } from './signature.js';

/**
 * ElevenLabs Agents Standard REST adapter (prod). One agent per profile (NO_AUDIO: audio retention disabled,
 * QA_AUDIO_30D: 30-day retention) x call variant (FREE / RETRY / BONUS: fixed agent-level duration caps).
 *
 * [ASSUMPTION] Endpoint and field shapes follow the public ElevenLabs Conversational AI API and must be confirmed
 * against the vendor docs before T8 (UPSTREAM-1):
 *  - GET    /v1/convai/conversation/token?agent_id=&participant_name=<correlationId>  -> { token }
 *  - GET    /v1/convai/conversations/{id}  -> { has_audio, metadata.participant_name (server-set),
 *                                               metadata.call_duration_secs, metadata.charging.llm_price } | 404
 *  - GET    /v1/convai/conversations?agent_id=&call_start_after_unix=&call_start_before_unix=&page_size=&cursor=
 *                                            -> { conversations: [{ conversation_id }], has_more, next_cursor }
 *  - DELETE /v1/convai/conversations/{id}  -> 2xx | 404 (already gone)
 *  - GET    /v1/convai/agents/{id}  -> the six-agent policy body (see agent-policy.ts: duration cap, overrides,
 *                                      record_voice / retention_days, LLM + max_tokens, bursting, template)
 * The duration cap is enforced by the vendor at AGENT level (asserted by verifyServerSidePolicy); the client
 * receives only the token, never dynamic variables or overrides.
 */
export type ElevenLabsAgentIds = Readonly<
  Record<VoiceAgentProfileName, Readonly<Record<VoiceCallVariant, string>>>
>;

export interface ElevenLabsOptions {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly agentIds: ElevenLabsAgentIds;
  readonly webhookSecret: string;
  readonly timeoutMs?: number;
  /** Upper bound of listing pages per agent and query; exceeding it fails the listing (never a partial list). */
  readonly maxListPages?: number;
}

const VARIANTS: readonly VoiceCallVariant[] = ['FREE', 'RETRY', 'BONUS'];
const PAGE_SIZE = 100;

/** The two workspaces the edge CSP and the browser know (ADR-S-T7-24); any other host is a configuration error, never a guess. */
export function voiceRegionOf(baseUrl: string): VoiceRegionName {
  const host = new URL(baseUrl).hostname;
  if (host === 'api.elevenlabs.io') return 'GLOBAL';
  if (host === 'api.eu.residency.elevenlabs.io') return 'EU';
  throw new RangeError(
    `ELEVENLABS_BASE_URL host ${host} is neither the GLOBAL nor the EU residency workspace`,
  );
}

export class ElevenLabsVoiceAgent implements VoiceAgentPort {
  readonly ledgerProvider = 'elevenlabs';
  readonly ledgerFamily = 'elevenlabs' as const;
  readonly voiceRegion: VoiceRegionName;

  constructor(private readonly options: ElevenLabsOptions) {
    if (!options.baseUrl.startsWith('https://')) throw new RangeError('ElevenLabs base URL must be https');
    this.voiceRegion = voiceRegionOf(options.baseUrl);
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

  async verifyServerSidePolicy(policy: VoiceAgentPolicy): Promise<void> {
    const fetchAgent = async (id: string) => ({
      id,
      body: await this.json(
        await this.call('GET', `/v1/convai/agents/${encodeURIComponent(id)}`),
        'agent lookup',
      ),
    });
    const bodies = async (ids: Readonly<Record<VoiceCallVariant, string>>) => ({
      FREE: await fetchAgent(ids.FREE),
      RETRY: await fetchAgent(ids.RETRY),
      BONUS: await fetchAgent(ids.BONUS),
    });
    assertAgentPolicy(
      {
        NO_AUDIO: await bodies(this.options.agentIds.NO_AUDIO),
        QA_AUDIO_30D: await bodies(this.options.agentIds.QA_AUDIO_30D),
      },
      policy,
    );
  }

  async mintConversationToken(request: MintRequest): Promise<MintedConversation> {
    const agent = this.options.agentIds[request.profile][request.variant];
    const query = new URLSearchParams({ agent_id: agent, participant_name: request.correlationId });
    const body = await this.json(
      await this.call('GET', `/v1/convai/conversation/token?${query.toString()}`),
      'token mint',
    );
    const token = bodyPath(body, 'token');
    if (typeof token !== 'string' || token === '') throw new VoiceVendorError('token mint returned no token');
    return { conversationToken: token };
  }

  async getConversationFacts(conversationId: string): Promise<ConversationFacts> {
    const res = await this.call('GET', `/v1/convai/conversations/${encodeURIComponent(conversationId)}`);
    if (res.status === 404) return CONVERSATION_NOT_FOUND;
    return parseConversationFacts(await this.json(res, 'conversation lookup'));
  }

  /** Every conversation id of one agent in the window, following the cursor to the end (bounded page count). */
  private async listAgentConversationIds(agent: string, after: Date, before: Date): Promise<string[]> {
    const ids: string[] = [];
    const maxPages = this.options.maxListPages ?? 50;
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const params = new URLSearchParams({
        agent_id: agent,
        call_start_after_unix: String(Math.floor(after.getTime() / 1000)),
        call_start_before_unix: String(Math.ceil(before.getTime() / 1000)),
        page_size: String(PAGE_SIZE),
      });
      if (cursor !== undefined) params.set('cursor', cursor);
      const body = await this.json(
        await this.call('GET', `/v1/convai/conversations?${params.toString()}`),
        'conversation list',
      );
      const list = bodyPath(body, 'conversations');
      if (!Array.isArray(list)) throw new VoiceVendorError('conversation list returned an unexpected body');
      for (const item of list) {
        const id = bodyPath(item, 'conversation_id');
        if (typeof id === 'string' && id !== '') ids.push(id);
      }
      if (bodyPath(body, 'has_more') !== true) return ids;
      const next = bodyPath(body, 'next_cursor');
      if (typeof next !== 'string' || next === '' || next === cursor) {
        throw new VoiceVendorError('conversation list has more pages but no usable cursor');
      }
      cursor = next;
    }
    throw new VoiceVendorError(`conversation list exceeds ${maxPages} pages`);
  }

  async listConversations(query: {
    profile: VoiceAgentProfileName;
    startedAfter: Date;
    startedBefore: Date;
  }): Promise<ConversationSummary[]> {
    const agents = new Set(VARIANTS.map((v) => this.options.agentIds[query.profile][v]));
    const seen = new Set<string>();
    const out: ConversationSummary[] = [];
    for (const agent of agents) {
      for (const id of await this.listAgentConversationIds(agent, query.startedAfter, query.startedBefore)) {
        if (seen.has(id)) continue;
        seen.add(id);
        // the listing carries no server-set correlation [ASSUMPTION]: one lookup per conversation per listing
        out.push({ conversationId: id, correlationId: (await this.getConversationFacts(id)).correlationId });
      }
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
