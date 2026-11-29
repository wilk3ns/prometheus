import { timingSafeEqual } from 'node:crypto';
import { ApiError, ElevenLabsPostCall, type VoiceToolCall } from '@prometheus/contracts';
import type { VoiceAgentPort } from '@prometheus/infra-ports';
import { completeness, toAcademicProfile, toMatchInput, validatePatches } from '../domain/slots.js';
import { slotMap, type Matcher } from './intake-service.js';
import type { IntakeStore, PostCallWorkflowPort, SlotExtractorPort } from './ports.js';
import type { SessionRefSigner } from './session-ref.js';

/**
 * ElevenLabs webhooks (ENG-T3 §4.4):
 *  - server tools: shared-secret header (constant-time) + authentic `session_ref` + the conversation bound to an
 *    ACTIVE voice session with a held slot, else 401; `save_profile_slots` (STT, never over USER_EDITED) and
 *    `preview_match_count` ($0, in-memory L1 + L2 count);
 *  - post-call: HMAC over the RAW body with timestamp tolerance (401 otherwise), conversation binding, Data
 *    Collection slots reconciled as STT (transcript fallback through RTE-intake.extract_slots), then the
 *    single-flight durable WF-11 (`voice-post-call:${conversation_id}`; a replayed webhook joins the same run).
 */
export interface VoiceWebhookDeps {
  readonly store: IntakeStore;
  readonly voice: VoiceAgentPort;
  readonly sessionRef: SessionRefSigner;
  readonly toolSecret: string;
  readonly matcher: Matcher;
  readonly extractor: SlotExtractorPort;
  readonly workflow: PostCallWorkflowPort;
  readonly nowMs: () => number;
}

function secretEquals(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const unauthorized = () => new ApiError('WEBHOOK_SIGNATURE_INVALID');

export class VoiceWebhooks {
  constructor(private readonly deps: VoiceWebhookDeps) {}

  async tool(tool: string, secretHeader: string | undefined, call: VoiceToolCall) {
    if (!secretEquals(secretHeader, this.deps.toolSecret)) throw unauthorized();
    const sessionId = this.deps.sessionRef.verify(call.session_ref);
    if (sessionId === undefined) throw unauthorized();
    const bound = await this.deps.store.bindConversation(sessionId, call.conversation_id);
    if (bound === 'MISMATCH' || bound === 'INACTIVE') throw unauthorized();
    const session = await this.deps.store.findSessionById(sessionId);
    // tools run only while the call holds its slot (the conversation is live)
    if (session === undefined || !session.slotActive) throw unauthorized();

    if (tool === 'save_profile_slots') {
      const { valid, rejected } = validatePatches(call.slots ?? []);
      if (valid.length > 0) await this.deps.store.upsertSlots(session.applicantId, sessionId, valid, 'STT');
      const done = completeness(slotMap(await this.deps.store.listSlots(session.applicantId)));
      return {
        saved: valid.length,
        rejected: rejected.map((r) => r.key),
        completeness_pct: done.pct,
        missing: done.missing,
      };
    }
    if (tool === 'preview_match_count') {
      const slots = slotMap(await this.deps.store.listSlots(session.applicantId));
      const done = completeness(slots);
      const gate = await this.deps.store.readGate(session.applicantId);
      if (
        done.missing.length > 0 ||
        gate?.dob == null ||
        gate.citizenshipCountry === null ||
        gate.residenceCountry === null
      ) {
        return { match_count: null, missing: done.missing };
      }
      const result = await this.deps.matcher.match(
        toMatchInput(toAcademicProfile(slots), {
          dob: gate.dob,
          citizenshipCountry: gate.citizenshipCountry,
          residenceCountry: gate.residenceCountry,
        }),
      );
      return { match_count: result.matches.length, missing: [] };
    }
    throw new ApiError('NOT_FOUND', `unknown tool ${tool.slice(0, 64)}`);
  }

  async postCall(rawBody: string, signature: string | undefined) {
    if (!this.deps.voice.verifyPostCallHmac(rawBody, signature, this.deps.nowMs())) throw unauthorized();
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new ApiError('VALIDATION_FAILED', 'body must be JSON');
    }
    const parsed = ElevenLabsPostCall.safeParse(json);
    if (!parsed.success) throw new ApiError('VALIDATION_FAILED', 'unexpected post-call payload');
    const event = parsed.data;
    if (event.type !== 'post_call_transcription')
      return { status: 'IGNORED' as const, type: event.type.slice(0, 64) };

    const ref = event.data.conversation_initiation_client_data?.dynamic_variables?.['session_ref'];
    const sessionId = typeof ref === 'string' ? this.deps.sessionRef.verify(ref) : undefined;
    if (sessionId === undefined) throw unauthorized();
    const conversationId = event.data.conversation_id;
    const bound = await this.deps.store.bindConversation(sessionId, conversationId);
    if (bound === 'MISMATCH') throw unauthorized();
    const session = await this.deps.store.findSessionById(sessionId);
    if (session === undefined || session.providerConversationId !== conversationId) throw unauthorized();

    // WF-11 step 2 (before the durable run: no applicant data is ever a workflow input in dbos_core)
    const collected = Object.entries(event.data.analysis?.data_collection_results ?? {})
      .filter(([, r]) => r.value !== null && r.value !== undefined && r.value !== '')
      .map(([key, r]) => ({ key, value: r.value }));
    let patches = validatePatches(collected).valid;
    if (patches.length === 0 && (event.data.transcript?.length ?? 0) > 0) {
      const transcript = (event.data.transcript ?? [])
        .map((t) => `${t.role}: ${t.message ?? ''}`)
        .join('\n')
        .slice(0, 20_000);
      const extracted = await this.deps.extractor.extract({
        transcript,
        idempotencyKey: `post-call:${conversationId}:extract`,
      });
      patches = validatePatches(extracted ?? []).valid;
    }
    if (patches.length > 0) await this.deps.store.upsertSlots(session.applicantId, sessionId, patches, 'STT');

    const summary = await this.deps.workflow.start({
      conversationId,
      sessionId,
      durationSeconds: Math.round(event.data.metadata.call_duration_secs),
      endedReason: (event.data.status ?? 'done').slice(0, 64),
    });
    return { status: 'ACCEPTED' as const, reconciled_slots: patches.length, ...summary };
  }
}
