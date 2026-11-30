import type { ConversationFacts, VoiceAgentPort } from '@prometheus/infra-ports';
import type { IntakeStore, SessionRow } from './ports.js';

/**
 * Server-side attribution of a vendor conversation to its voice slot (V1; T3 cycle-2 HIGH + LOW-2):
 *  1. a conversation already bound to a session resolves from our own store (no vendor round trip: the tool
 *     webhook keeps its < 1,500 ms budget after the first call);
 *  2. otherwise the vendor reports the server-set correlation (our slot id) of the token the conversation was
 *     started with, and the conversation is bound to that slot.
 * Anything else is UNATTRIBUTED, with the reason, and it is never silently dropped: the caller meters, purges and
 * alerts. SLOT_MISMATCH means the slot already holds another conversation (a second conversation per token).
 */
export type UnattributedReason =
  'VENDOR_NOT_FOUND' | 'NO_CORRELATION' | 'UNKNOWN_SESSION' | 'SESSION_INACTIVE' | 'SLOT_MISMATCH';

export type Attribution =
  | { readonly kind: 'ATTRIBUTED'; readonly session: SessionRow }
  | {
      readonly kind: 'UNATTRIBUTED';
      readonly reason: UnattributedReason;
      /** SLOT_MISMATCH only: the slot whose token started this extra conversation. */
      readonly mismatchedSlotId: string | undefined;
      readonly facts: ConversationFacts;
    };

/** Slot ids are UUIDs; anything else from the vendor is not one of ours (and never reaches a uuid column). */
const SLOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class ConversationAttribution {
  constructor(
    private readonly store: IntakeStore,
    private readonly voice: VoiceAgentPort,
  ) {}

  async resolve(conversationId: string): Promise<Attribution> {
    const bound = await this.store.findSessionByConversation(conversationId);
    if (bound !== undefined) return { kind: 'ATTRIBUTED', session: bound };
    const facts = await this.voice.getConversationFacts(conversationId);
    const unattributed = (reason: UnattributedReason, mismatchedSlotId?: string): Attribution => ({
      kind: 'UNATTRIBUTED',
      reason,
      mismatchedSlotId,
      facts,
    });
    if (!facts.found) return unattributed('VENDOR_NOT_FOUND');
    if (facts.correlationId === undefined) return unattributed('NO_CORRELATION');
    if (!SLOT_ID.test(facts.correlationId)) return unattributed('UNKNOWN_SESSION');
    const session = await this.store.findSessionById(facts.correlationId);
    if (session === undefined) return unattributed('UNKNOWN_SESSION');
    const outcome = await this.store.bindConversation(session.id, conversationId);
    if (outcome === 'MISMATCH') return unattributed('SLOT_MISMATCH', session.id);
    if (outcome === 'INACTIVE') return unattributed('SESSION_INACTIVE');
    const fresh = await this.store.findSessionById(session.id);
    return fresh === undefined ? unattributed('UNKNOWN_SESSION') : { kind: 'ATTRIBUTED', session: fresh };
  }
}
