import { timingSafeEqual } from 'node:crypto';
import { ApiError, ElevenLabsPostCall, type VoiceToolCall } from '@prometheus/contracts';
import type { VoiceAgentPort } from '@prometheus/infra-ports';
import { completeness, toAcademicProfile, toMatchInput, validatePatches } from '../domain/slots.js';
import { slotMap, type Matcher } from './intake-service.js';
import {
  endedReasonOf,
  type EndedReason,
  type IntakeStore,
  type PostCallSummary,
  type PostCallWorkflowPort,
  type SlotExtractorPort,
} from './ports.js';
import type { UnattributedCalls } from './unattributed-call.js';
import type { ConversationAttribution } from './voice-attribution.js';
import type { StructuredLog } from './voice-meter.js';

/**
 * ElevenLabs webhooks (ENG-T3 §4.4; T3 review V1). Binding is SERVER-SIDE: the vendor reports, for a conversation
 * id, the `correlationId` (our slot id) of the token it was started with. Nothing the client sends (no
 * `session_ref`, no dynamic variable, no override) can bind, unbind or skip a call.
 *  - server tools: shared-secret header (constant-time) + a conversation the vendor attributes to a held slot;
 *    `save_profile_slots` (STT, never over USER_EDITED) and `preview_match_count` ($0 L1 + L2 count);
 *  - post-call: HMAC over the RAW body with timestamp tolerance (401 otherwise); Data Collection slots reconciled
 *    as STT while the session is still ACTIVE (LOW-7); then the single-flight durable WF-11.
 * A verified post-call that cannot be attributed to its own slot (no / unknown correlation, a second conversation
 * on a slot, an inactive session) FAILS CLOSED (T3 cycle-2 HIGH): it is metered as our cost, purged at the vendor
 * and raised as P1, and a second conversation on a slot is charged to that slot's applicant as an extra call.
 */
export interface VoiceWebhookDeps {
  readonly store: IntakeStore;
  readonly voice: VoiceAgentPort;
  readonly toolSecret: string;
  readonly matcher: Matcher;
  readonly extractor: SlotExtractorPort;
  readonly workflow: PostCallWorkflowPort;
  readonly attribution: ConversationAttribution;
  readonly unattributed: UnattributedCalls;
  readonly nowMs: () => number;
  /** How long the webhook waits for WF-11 before acknowledging (the run continues durably). */
  readonly awaitWorkflowMs: number;
  readonly log: StructuredLog;
}

function secretEquals(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

const unauthorized = () => new ApiError('WEBHOOK_SIGNATURE_INVALID');

/** A vendor status we may log verbatim: short, lower-case words; anything else is free text of a third party. */
const LOGGABLE_STATUS = /^[a-z][a-z_-]{0,31}$/;

/** The vendor status as the closed set at the webhook boundary (TC-22 TQ5); an unmapped value is logged P3, never as raw free text. */
export function mapVendorStatus(raw: string, log: StructuredLog): EndedReason {
  const mapped = endedReasonOf(raw);
  if (mapped === 'OTHER')
    log({
      event: 'VOICE_ENDED_REASON_UNMAPPED',
      severity: 'P3',
      raw: LOGGABLE_STATUS.test(raw) ? raw : 'NONCONFORMING',
    });
  return mapped;
}

export class VoiceWebhooks {
  constructor(private readonly deps: VoiceWebhookDeps) {}

  async tool(tool: string, secretHeader: string | undefined, call: VoiceToolCall) {
    if (!secretEquals(secretHeader, this.deps.toolSecret)) throw unauthorized();
    const attributed = await this.deps.attribution.resolve(call.conversation_id);
    // tools run only for an attributed call that holds its slot (the conversation is live); the post-call webhook
    // settles anything unattributed
    if (attributed.kind !== 'ATTRIBUTED') throw unauthorized();
    const session = attributed.session;
    if (!session.slotActive || session.status !== 'ACTIVE') throw unauthorized();

    if (tool === 'save_profile_slots') {
      const { valid, rejected } = validatePatches(call.slots ?? []);
      if (valid.length > 0) await this.deps.store.upsertSlots(session.applicantId, session.id, valid, 'STT');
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
    if (event.type !== 'post_call_transcription') {
      return { status: 'IGNORED' as const, type: event.type.slice(0, 64) };
    }
    const conversationId = event.data.conversation_id;
    const durationSeconds = Math.round(event.data.metadata.call_duration_secs);
    const attributed = await this.deps.attribution.resolve(conversationId);
    if (attributed.kind === 'UNATTRIBUTED') {
      const settled = await this.deps.unattributed.settle({
        conversationId,
        reason: attributed.reason,
        durationSeconds,
        llmCostUsd: attributed.facts.llmCostUsd,
        mismatchedSlotId: attributed.mismatchedSlotId,
      });
      return {
        status: 'UNATTRIBUTED' as const,
        reason: attributed.reason,
        call_cost_usd: settled.callCostUsd,
        extra_call_charged: settled.extraCallCharged,
      };
    }
    const session = attributed.session;

    // WF-11 step 2 (before the durable run: no applicant data is ever a workflow input in dbos_core); LOW-7: never
    // after the intake was completed
    let reconciled = 0;
    if (session.status === 'ACTIVE') {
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
      if (patches.length > 0)
        await this.deps.store.upsertSlots(session.applicantId, session.id, patches, 'STT');
      reconciled = patches.length;
    }

    const started = await this.deps.workflow.start({
      conversationId,
      slotId: session.id,
      durationSeconds,
      endedReason: mapVendorStatus(event.data.status ?? 'done', this.deps.log),
      mode: 'VERIFIED',
    });
    const summary = await Promise.race<PostCallSummary | null>([
      started.result,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), this.deps.awaitWorkflowMs).unref()),
    ]);
    return summary === null
      ? {
          status: 'ACCEPTED' as const,
          reconciled_slots: reconciled,
          workflowId: started.workflowId,
          pending: true,
        }
      : { status: 'ACCEPTED' as const, reconciled_slots: reconciled, ...summary };
  }
}
