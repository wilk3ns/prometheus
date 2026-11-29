import { randomBytes } from 'node:crypto';
import {
  VoiceVendorError,
  type ConversationFacts,
  type MintRequest,
  type MintedConversation,
  type VoiceAgentPort,
} from '@prometheus/infra-ports';
import { verifyPostCallSignature } from '../elevenlabs/signature.js';

/**
 * LOCAL ONLY: in-process ElevenLabs stand-in behind VoiceAgentPort. Webhooks use the real signature scheme
 * (`elevenlabs/signature.ts`). Any conversation id exists (without audio) until it is deleted; tests can mark
 * conversations as carrying audio, make the next mint fail, or make deletes fail a number of times.
 */
export class VoiceAgentFake implements VoiceAgentPort {
  readonly ledgerProvider = 'voice-fake';
  readonly ledgerFamily = 'replay' as const;
  readonly mints: MintRequest[] = [];
  readonly deletes: string[] = [];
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

  mintConversationToken(request: MintRequest): Promise<MintedConversation> {
    this.mints.push(request);
    if (this.failMints > 0) {
      this.failMints -= 1;
      return Promise.reject(new VoiceVendorError('voice-fake: simulated mint failure'));
    }
    return Promise.resolve({ conversationToken: `fake-token-${randomBytes(12).toString('hex')}` });
  }

  getConversationFacts(conversationId: string): Promise<ConversationFacts> {
    if (this.deleted.has(conversationId))
      return Promise.resolve({ found: false, hasAudio: false, llmCostUsd: undefined });
    return Promise.resolve({
      found: true,
      hasAudio: this.withAudio.has(conversationId),
      llmCostUsd: this.llmCostUsd,
    });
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
