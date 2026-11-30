import { randomBytes } from 'node:crypto';
import {
  VoiceVendorError,
  type ConversationFacts,
  type ConversationSummary,
  type MintRequest,
  type MintedConversation,
  type VoiceAgentPort,
  type VoiceAgentProfileName,
} from '@prometheus/infra-ports';
import { verifyPostCallSignature } from '../elevenlabs/signature.js';

/**
 * LOCAL ONLY: in-process ElevenLabs stand-in behind VoiceAgentPort. Webhooks use the real signature scheme
 * (`elevenlabs/signature.ts`). Vendor semantics it emulates:
 *  - a minted token `fake-token.<handle>` belongs to exactly one server-side `correlationId` (the slot id);
 *  - the client connecting with it creates the conversation `fakeconv.<handle>` (`conversationIdFor(token)`),
 *    which reports that correlationId back: binding never depends on what the client sends;
 *  - unknown conversation ids do not exist; deleted ones are gone.
 * Tests can mark audio as present, set durations, and make mints / deletes fail a number of times.
 */
interface MintedToken {
  readonly correlationId: string;
  readonly profile: VoiceAgentProfileName;
}

interface Conversation {
  readonly profile: VoiceAgentProfileName;
  readonly correlationId: string;
  readonly startedAt: Date;
  durationSeconds: number | undefined;
}

export function conversationIdFor(conversationToken: string): string {
  const handle = /^fake-token\.([0-9a-f]{32})$/.exec(conversationToken)?.[1];
  if (handle === undefined) throw new RangeError('not a voice-fake token');
  return `fakeconv.${handle}`;
}

export class VoiceAgentFake implements VoiceAgentPort {
  readonly ledgerProvider = 'voice-fake';
  readonly ledgerFamily = 'replay' as const;
  readonly mints: MintRequest[] = [];
  readonly deletes: string[] = [];
  private readonly tokens = new Map<string, MintedToken>();
  private readonly conversations = new Map<string, Conversation>();
  private readonly deleted = new Set<string>();
  private readonly withAudio = new Set<string>();
  private failMints = 0;
  private failDeletes = 0;

  constructor(
    private readonly webhookSecret: string,
    private readonly llmCostUsd: number | undefined = undefined,
  ) {}

  failNextMints(count: number): void {
    this.failMints = count;
  }

  failNextDeletes(count: number): void {
    this.failDeletes = count;
  }

  markAudioPresent(conversationId: string): void {
    this.withAudio.add(conversationId);
  }

  /** The client connects with the token (the vendor creates the conversation); returns its id. */
  connect(conversationToken: string, durationSeconds?: number, startedAt = new Date()): string {
    const id = conversationIdFor(conversationToken);
    const conversation = this.ensure(id, startedAt);
    if (conversation === undefined) throw new RangeError('unknown token');
    conversation.durationSeconds = durationSeconds;
    return id;
  }

  private ensure(conversationId: string, startedAt = new Date()): Conversation | undefined {
    const existing = this.conversations.get(conversationId);
    if (existing !== undefined) return existing;
    const handle = /^fakeconv\.([0-9a-f]{32})$/.exec(conversationId)?.[1];
    const minted = handle === undefined ? undefined : this.tokens.get(handle);
    if (minted === undefined) return undefined;
    const created: Conversation = { ...minted, startedAt, durationSeconds: undefined };
    this.conversations.set(conversationId, created);
    return created;
  }

  verifyServerSidePolicy(): Promise<void> {
    return Promise.resolve(); // fake agents are capped at 480 s with client overrides disabled by construction
  }

  mintConversationToken(request: MintRequest): Promise<MintedConversation> {
    this.mints.push(request);
    if (this.failMints > 0) {
      this.failMints -= 1;
      return Promise.reject(new VoiceVendorError('voice-fake: simulated mint failure'));
    }
    const handle = randomBytes(16).toString('hex');
    this.tokens.set(handle, { correlationId: request.correlationId, profile: request.profile });
    return Promise.resolve({ conversationToken: `fake-token.${handle}` });
  }

  getConversationFacts(conversationId: string): Promise<ConversationFacts> {
    const conversation = this.deleted.has(conversationId) ? undefined : this.ensure(conversationId);
    if (conversation === undefined) {
      return Promise.resolve({
        found: false,
        hasAudio: false,
        llmCostUsd: undefined,
        correlationId: undefined,
        durationSeconds: undefined,
      });
    }
    return Promise.resolve({
      found: true,
      hasAudio: this.withAudio.has(conversationId),
      llmCostUsd: this.llmCostUsd,
      correlationId: conversation.correlationId,
      durationSeconds: conversation.durationSeconds,
    });
  }

  listConversations(query: {
    profile: VoiceAgentProfileName;
    startedAfter: Date;
    startedBefore: Date;
  }): Promise<ConversationSummary[]> {
    const out: ConversationSummary[] = [];
    for (const [id, c] of this.conversations) {
      if (this.deleted.has(id) || c.profile !== query.profile) continue;
      if (c.startedAt < query.startedAfter || c.startedAt > query.startedBefore) continue;
      out.push({ conversationId: id, correlationId: c.correlationId });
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

  verifyPostCallHmac(rawBody: string, signatureHeader: string | undefined, nowMs: number): boolean {
    return verifyPostCallSignature(this.webhookSecret, rawBody, signatureHeader, nowMs);
  }
}
