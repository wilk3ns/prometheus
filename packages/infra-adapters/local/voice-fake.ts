import { randomBytes, randomUUID } from 'node:crypto';
import {
  VoiceVendorError,
  type ConversationFacts,
  type ConversationSummary,
  type MintRequest,
  type MintedConversation,
  type VoiceAgentPort,
  type VoiceAgentProfileName,
  type VoiceCallVariant,
} from '@prometheus/infra-ports';
import { CONVERSATION_NOT_FOUND, parseConversationFacts } from '../elevenlabs/conversation-body.js';
import { verifyPostCallSignature } from '../elevenlabs/signature.js';

/**
 * LOCAL ONLY: in-process ElevenLabs stand-in behind VoiceAgentPort. Webhooks use the real signature scheme and
 * conversation bodies go through the real parser (`elevenlabs/conversation-body.ts`), so the fake applies the
 * prod trust rules. Default vendor semantics:
 *  - a minted token `fake-token.<handle>` belongs to exactly one server-side `correlationId` (the slot id), set as
 *    the conversation's server-side `participant_name`;
 *  - the client connecting with it creates the conversation `fakeconv.<handle>` (`conversationIdFor(token)`);
 *  - unknown conversation ids do not exist; deleted ones are gone.
 * Vendor-assumption FAILURE modes (T3 cycle-2 HIGH), set with `setBehaviour`:
 *  - `dropCorrelation`: the vendor never echoes `participant_name`;
 *  - `honourClientUserId`: the vendor records the client SDK `user_id` given to `connect`;
 *  - `multipleConversationsPerToken`: re-connecting with a token starts a new conversation `fakeconv.<handle>.<n>`.
 * Tests can also mark audio present, set durations, seed foreign conversations, fail mints / deletes / the policy.
 */
export interface VoiceFakeBehaviour {
  readonly dropCorrelation: boolean;
  readonly honourClientUserId: boolean;
  readonly multipleConversationsPerToken: boolean;
}

const DEFAULT_BEHAVIOUR: VoiceFakeBehaviour = {
  dropCorrelation: false,
  honourClientUserId: false,
  multipleConversationsPerToken: false,
};

interface MintedToken {
  readonly correlationId: string;
  readonly profile: VoiceAgentProfileName;
  readonly variant: VoiceCallVariant;
  connections: number;
}

interface Conversation {
  readonly profile: VoiceAgentProfileName;
  readonly participantName: string | undefined;
  readonly userId: string | undefined;
  readonly startedAt: Date;
  durationSeconds: number | undefined;
}

const TOKEN = /^fake-token\.([0-9a-f]{32})$/;
const BASE_CONVERSATION = /^fakeconv\.([0-9a-f]{32})$/;

export function conversationIdFor(conversationToken: string): string {
  const handle = TOKEN.exec(conversationToken)?.[1];
  if (handle === undefined) throw new RangeError('not a voice-fake token');
  return `fakeconv.${handle}`;
}

export class VoiceAgentFake implements VoiceAgentPort {
  readonly ledgerProvider = 'voice-fake';
  readonly ledgerFamily = 'replay' as const;
  readonly mints: MintRequest[] = [];
  readonly deletes: string[] = [];
  /** Number of `listConversations` / `getConversationFacts` calls (vendor load of the sweeper). */
  listCalls = 0;
  factsCalls = 0;
  private readonly tokens = new Map<string, MintedToken>();
  private readonly conversations = new Map<string, Conversation>();
  private readonly deleted = new Set<string>();
  private readonly withAudio = new Set<string>();
  private behaviour: VoiceFakeBehaviour = DEFAULT_BEHAVIOUR;
  private failMints = 0;
  private failDeletes = 0;
  private policyFails = false;

  constructor(
    private readonly webhookSecret: string,
    private readonly llmCostUsd: number | undefined = undefined,
  ) {}

  setBehaviour(behaviour: Partial<VoiceFakeBehaviour>): void {
    this.behaviour = { ...DEFAULT_BEHAVIOUR, ...behaviour };
  }

  failNextMints(count: number): void {
    this.failMints = count;
  }

  failNextDeletes(count: number): void {
    this.failDeletes = count;
  }

  /** The agents' server-side policy cannot be verified while set (LOW-1). */
  failPolicy(fails: boolean): void {
    this.policyFails = fails;
  }

  markAudioPresent(conversationId: string): void {
    this.withAudio.add(conversationId);
  }

  /**
   * The client connects with the token (the vendor creates the conversation); returns its id. `client.userId` is
   * the client-settable SDK user id (recorded only in `honourClientUserId` mode, never trusted by the parser).
   */
  connect(
    conversationToken: string,
    durationSeconds?: number,
    startedAt = new Date(),
    client: { readonly userId?: string } = {},
  ): string {
    const handle = TOKEN.exec(conversationToken)?.[1];
    const minted = handle === undefined ? undefined : this.tokens.get(handle);
    if (handle === undefined || minted === undefined) throw new RangeError('unknown token');
    const base = `fakeconv.${handle}`;
    let id = base;
    if (this.conversations.has(base) && this.behaviour.multipleConversationsPerToken) {
      minted.connections += 1;
      id = `${base}.${minted.connections + 1}`;
    }
    const conversation = this.conversations.get(id) ?? this.create(id, minted, startedAt, client.userId);
    conversation.durationSeconds = durationSeconds;
    return id;
  }

  /** Conversations of other workspaces' callers in the same agent window (listing load; never attributable here). */
  seedForeignConversations(count: number, profile: VoiceAgentProfileName, startedAt: Date): string[] {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = `fakeconv.${randomBytes(16).toString('hex')}`;
      this.conversations.set(id, {
        profile,
        participantName: randomUUID(),
        userId: undefined,
        startedAt,
        durationSeconds: 60,
      });
      ids.push(id);
    }
    return ids;
  }

  private create(
    id: string,
    minted: MintedToken,
    startedAt: Date,
    clientUserId: string | undefined,
  ): Conversation {
    const created: Conversation = {
      profile: minted.profile,
      participantName: this.behaviour.dropCorrelation ? undefined : minted.correlationId,
      userId: this.behaviour.honourClientUserId ? clientUserId : undefined,
      startedAt,
      durationSeconds: undefined,
    };
    this.conversations.set(id, created);
    return created;
  }

  /** A webhook may arrive before `connect` is simulated: the token's first conversation then exists already. */
  private ensure(conversationId: string): Conversation | undefined {
    const existing = this.conversations.get(conversationId);
    if (existing !== undefined) return existing;
    const handle = BASE_CONVERSATION.exec(conversationId)?.[1];
    const minted = handle === undefined ? undefined : this.tokens.get(handle);
    return minted === undefined ? undefined : this.create(conversationId, minted, new Date(), undefined);
  }

  verifyServerSidePolicy(maxSecondsByVariant: Readonly<Record<VoiceCallVariant, number>>): Promise<void> {
    if (this.policyFails)
      return Promise.reject(new VoiceVendorError('voice-fake: agent policy unverifiable'));
    const valid = Object.values(maxSecondsByVariant).every((s) => Number.isInteger(s) && s > 0 && s <= 480);
    // fake agents are built with exactly these caps and client overrides disabled
    return valid ? Promise.resolve() : Promise.reject(new VoiceVendorError('voice-fake: invalid agent caps'));
  }

  mintConversationToken(request: MintRequest): Promise<MintedConversation> {
    this.mints.push(request);
    if (this.failMints > 0) {
      this.failMints -= 1;
      return Promise.reject(new VoiceVendorError('voice-fake: simulated mint failure'));
    }
    const handle = randomBytes(16).toString('hex');
    this.tokens.set(handle, {
      correlationId: request.correlationId,
      profile: request.profile,
      variant: request.variant,
      connections: 0,
    });
    return Promise.resolve({ conversationToken: `fake-token.${handle}` });
  }

  getConversationFacts(conversationId: string): Promise<ConversationFacts> {
    this.factsCalls += 1;
    const conversation = this.deleted.has(conversationId) ? undefined : this.ensure(conversationId);
    if (conversation === undefined) return Promise.resolve(CONVERSATION_NOT_FOUND);
    // the vendor-shaped body goes through the prod parser (server-set participant_name only)
    return Promise.resolve(
      parseConversationFacts({
        has_audio: this.withAudio.has(conversationId),
        ...(conversation.userId === undefined ? {} : { user_id: conversation.userId }),
        metadata: {
          ...(conversation.participantName === undefined
            ? {}
            : { participant_name: conversation.participantName }),
          ...(conversation.durationSeconds === undefined
            ? {}
            : { call_duration_secs: conversation.durationSeconds }),
          ...(this.llmCostUsd === undefined ? {} : { charging: { llm_price: this.llmCostUsd } }),
        },
      }),
    );
  }

  listConversations(query: {
    profile: VoiceAgentProfileName;
    startedAfter: Date;
    startedBefore: Date;
  }): Promise<ConversationSummary[]> {
    this.listCalls += 1;
    const out: ConversationSummary[] = [];
    for (const [id, c] of this.conversations) {
      if (this.deleted.has(id) || c.profile !== query.profile) continue;
      if (c.startedAt < query.startedAfter || c.startedAt > query.startedBefore) continue;
      out.push({ conversationId: id, correlationId: c.participantName });
    }
    return Promise.resolve(out);
  }

  deleteConversation(conversationId: string): Promise<void> {
    this.deletes.push(conversationId);
    if (this.failDeletes > 0) {
      this.failDeletes -= 1;
      return Promise.reject(new VoiceVendorError('voice-fake: simulated delete failure'));
    }
    this.deleted.add(conversationId);
    this.withAudio.delete(conversationId);
    return Promise.resolve();
  }

  /** True once the vendor no longer holds the conversation. */
  isDeleted(conversationId: string): boolean {
    return this.deleted.has(conversationId);
  }

  verifyPostCallHmac(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean {
    return verifyPostCallSignature(this.webhookSecret, rawBody, signatureHeader, nowMs);
  }
}
