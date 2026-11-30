import { ExtractSlotsResult, IntakeChatResult, type Locale } from '@prometheus/contracts';
import { canonicalJson } from '@prometheus/kernel';
import type { ModelRouter } from '@prometheus/ai';
import { SLOT_CATALOG_PROMPT, type SlotMap } from '../domain/slots.js';
import type { ChatTurnOutput, IntakeChatPort, SlotExtractorPort } from '../app/ports.js';

/**
 * Intake model access, ONLY through the ModelRouter (ENG-T3 §4.3). Applicant text is APPLICANT_PII: the router
 * serves it only from endpoints on the PII host allowlists (or replay) and fences it as untrusted user data.
 * The template variables carry no identifiers (no session / applicant id), so replay cassette keys depend only on
 * the conversation state and the text.
 */
export class RouterIntakeChat implements IntakeChatPort {
  constructor(private readonly router: ModelRouter) {}

  async turn(args: {
    language: Locale;
    currentSlots: SlotMap;
    text: string;
    idempotencyKey: string;
    callKey: string;
  }): Promise<ChatTurnOutput | undefined> {
    const result = await this.router.generate({
      route: 'RTE-intake.chat',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: args.idempotencyKey,
      callKey: args.callKey,
      vars: intakeChatVars(args.language, args.currentSlots),
      untrusted: [{ kind: 'user', url: 'about:applicant-chat', text: args.text }],
      schema: IntakeChatResult,
      schemaName: 'intake_chat_result',
    });
    if (!result.ok) return undefined;
    return { reply: result.value.reply, patches: result.value.slot_patches, costUsd: result.costUsd };
  }
}

/** Template variables of RTE-intake.chat (shared with cassette synthesis). */
export function intakeChatVars(language: Locale, currentSlots: SlotMap): Record<string, string> {
  return { language, slot_catalog: SLOT_CATALOG_PROMPT, current_slots: canonicalJson(currentSlots) };
}

export class RouterSlotExtractor implements SlotExtractorPort {
  constructor(private readonly router: ModelRouter) {}

  async extract(args: { transcript: string; idempotencyKey: string }) {
    const result = await this.router.generate({
      route: 'RTE-intake.extract_slots',
      dataClass: 'APPLICANT_PII',
      idempotencyKey: args.idempotencyKey,
      vars: { slot_catalog: SLOT_CATALOG_PROMPT },
      untrusted: [{ kind: 'user', url: 'about:voice-transcript', text: args.transcript }],
      schema: ExtractSlotsResult,
      schemaName: 'extract_slots_result',
    });
    return result.ok ? result.value.slot_patches : undefined;
  }
}
