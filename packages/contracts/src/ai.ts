import { z } from 'zod';
import { LAYER_FIELD_SCHEMAS, ProposalCitation, SlotCompleteness, type WikiLayer } from './wiki.js';

/**
 * AI contracts (ENG-T2 §1, §3, §4). Every model output is parsed against one of these schemas; the same Zod
 * schema produces the JSON Schema sent to the provider. A parsed output is still untrusted: deterministic
 * validators and the publish gate decide what is written.
 */

/** Logical model family. `replay` is only ever a physical provider (cassettes), never a logical family. */
export const ModelFamily = z.enum(['openai-gpt', 'google-gemini']);
export type ModelFamily = z.infer<typeof ModelFamily>;

export const ModelTier = z.enum(['gg.lite', 'gg.flash', 'gg.pro', 'oa.mini', 'oa.flagship', 'emb']);
export type ModelTier = z.infer<typeof ModelTier>;

/** What a call may carry. Official web/PDF text only, or applicant data (EU-approved endpoints only). */
export const DataClass = z.enum(['OFFICIAL_SOURCE_ONLY', 'APPLICANT_PII']);
export type DataClass = z.infer<typeof DataClass>;

export const RouteId = z.enum([
  'RTE-wiki.link_healer',
  'RTE-wiki.baseline_extract',
  'RTE-wiki.deep_extract',
  'RTE-wiki.deep_verify',
  'RTE-matching.embed',
  'RTE-matching.triage',
  'RTE-intake.chat',
  'RTE-intake.extract_slots',
  'RTE-doc.vlm',
  'RTE-essay.review',
  'RTE-counselor.answer',
]);
export type RouteId = z.infer<typeof RouteId>;

/** `econ.ai_usage_ledger.outcome` values. */
export const CallOutcome = z.enum([
  'OK',
  'SCHEMA_INVALID',
  'ABSTAIN',
  'BUDGET',
  'DEADLINE',
  'POLICY_DENIED',
  'ERROR',
  /** A hedged leg that lost the race and was aborted (booked as a reservation: the vendor may have billed its input). */
  'HEDGE_CANCELLED',
]);
export type CallOutcome = z.infer<typeof CallOutcome>;

/** `econ.ai_usage_ledger.subsystem` values (ENG-T4 Q3: widened by migration 0005). */
export const AiSubsystem = z.enum([
  'WIKI_BASELINE',
  'WIKI_DEEP_VERIFY',
  'MATCHING',
  'VOICE',
  'INTAKE_CHAT',
  'DOC_VLM',
  'ESSAY_REVIEW',
  'COUNSELOR',
]);
export type AiSubsystem = z.infer<typeof AiSubsystem>;

/**
 * Agent A output for one node of one layer. `fields` defaults to the full layer schema; callers may pass a
 * narrower proposal schema (e.g. without ops-owned columns a model must never propose).
 */
export function wikiNodeProposalSchema(
  layer: WikiLayer,
  fields: z.ZodType<Record<string, unknown>> = LAYER_FIELD_SCHEMAS[layer],
) {
  return z.strictObject({
    layer: z.literal(layer),
    node_key: z.string().min(1),
    fields,
    slot_completeness: SlotCompleteness,
    abstain_fields: z.array(z.string().min(1)),
    citations: z.array(ProposalCitation),
  });
}

/** Layer-agnostic view of a parsed proposal (fields are re-parsed against the layer schema before commit). */
export interface WikiNodeProposal {
  readonly layer: WikiLayer;
  readonly node_key: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly slot_completeness: z.infer<typeof SlotCompleteness>;
  readonly abstain_fields: readonly string[];
  readonly citations: ReadonlyArray<z.infer<typeof ProposalCitation>>;
}

export const Discrepancy = z.strictObject({
  field_path: z.string().min(1),
  kind: z.enum(['VALUE_MISMATCH', 'EU_VS_NONEU', 'STALE_SEASON', 'UNSUPPORTED_BY_SOURCE', 'OTHER']),
  detail: z.string().min(1).max(2_000),
});
export type Discrepancy = z.infer<typeof Discrepancy>;

/** Agent B output: an independent audit of Agent A's proposal against the raw sources. */
export const VerificationReport = z.strictObject({
  verification_score: z.number().min(0).max(1),
  checked_paths: z.array(z.string().min(1)),
  discrepancies: z.array(Discrepancy),
});
export type VerificationReport = z.infer<typeof VerificationReport>;

/** RTE-wiki.link_healer: the model may only pick one of the offered candidates (or none). */
export const LinkHealerResult = z.strictObject({
  chosen_url: z.string().nullable(),
  rationale: z.string().max(500),
});
export type LinkHealerResult = z.infer<typeof LinkHealerResult>;

/** RTE-matching.triage: soft boosts only (0..10); the router's caller enforces the L1-subset post-condition. */
export const TriageResult = z.strictObject({
  boosts: z.array(
    z.strictObject({
      program_id: z.string().min(1),
      boost: z.number().min(0).max(10),
      rationale: z.string().max(300),
    }),
  ),
});
export type TriageResult = z.infer<typeof TriageResult>;

/**
 * RTE-counselor.answer output (TC-19 F-12): the reply text and two flags. The flags only OPEN tickets for humans; nothing a model says here
 * triggers a payment, a Wiki write or a message by itself. The reply is shown only after the shared claim validator passes it.
 */
export const COUNSELOR_REPLY_MAX_CHARS = 900;
export const CounselorAnswer = z.strictObject({
  reply: z.string().min(1).max(COUNSELOR_REPLY_MAX_CHARS),
  /** The student asked for a person, or the question needs one. */
  needs_human: z.boolean(),
  /** A Slice Card contradicts what the student was told or what another card says. */
  wiki_contradiction: z.boolean(),
});
export type CounselorAnswer = z.infer<typeof CounselorAnswer>;

/**
 * `POST /api/v1/counselor/messages`: the student's question. The 1,000-character limit of TC-19 F-12.3 is a 422 raised by the route (a closed
 * 8,000-character bound here only stops a body that was never a question); the body names no applicant: the principal is the applicant.
 */
export const CounselorMessageRequest = z.strictObject({ message: z.string().trim().min(1).max(8_000) });
export type CounselorMessageRequest = z.infer<typeof CounselorMessageRequest>;

/** `GET /api/v1/counselor/messages` (docs/05): the applicant's own conversation across web and Telegram, newest first, in pages. `next_before` is the cursor of the next (older) page, null on the last. */
export const COUNSELOR_HISTORY_PAGE = 50;
export const CounselorHistoryQuery = z.strictObject({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(COUNSELOR_HISTORY_PAGE),
});
export type CounselorHistoryQuery = z.infer<typeof CounselorHistoryQuery>;
export const CounselorHistoryMessage = z.strictObject({
  id: z.uuid(),
  role: z.enum(['STUDENT', 'AI', 'STAFF', 'SYSTEM']),
  channel: z.enum(['WEB', 'TELEGRAM', 'OPS_CONSOLE']),
  text: z.string(),
  is_ai_generated: z.boolean(),
  claim_validator_result: z.string(),
  /** The Wiki nodes an AI reply was grounded on (kind, node id, version); empty for any other message. */
  sources: z.array(z.strictObject({ kind: z.string(), node_id: z.string(), version: z.number().int() })),
  created_at: z.iso.datetime(),
});
export const CounselorHistoryResponse = z.strictObject({
  messages: z.array(CounselorHistoryMessage),
  next_before: z.uuid().nullable(),
  /** M-38: whether a human takeover of the thread is active now, so a client reloading mid-takeover knows to keep polling for the staff reply. */
  takeover: z.strictObject({ active: z.boolean() }),
});
export type CounselorHistoryResponse = z.infer<typeof CounselorHistoryResponse>;
