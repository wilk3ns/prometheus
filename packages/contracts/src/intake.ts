import { z } from 'zod';
import { Locale } from './identity.js';
import { ApplicantExam } from './matching.js';
import { AdmissionSeason, DegreeLevel, DiplomaType, Iso2 } from './wiki.js';

/** ENG-T3 §4 intake DTOs: intent router, session start, slot catalog, chat turn, ElevenLabs webhooks. */

export const IntentRouteRequest = z.strictObject({
  degree_stage: z.enum(['SCHOOL_FINAL_YEAR', 'SCHOOL_GRADUATE', 'BACHELOR_IN_PROGRESS', 'BACHELOR_GRADUATE']),
  target_intake: z.enum(['THIS_YEAR', 'NEXT_YEAR', 'LATER']),
  exam_readiness: z.enum(['HAS_CERTIFICATE', 'PREPARING', 'NOT_STARTED']),
});
export type IntentRouteRequest = z.infer<typeof IntentRouteRequest>;

export const IntentRoute = z.enum(['VOICE_ELIGIBLE', 'CHAT_REDIRECT']);
export type IntentRoute = z.infer<typeof IntentRoute>;

export const StartSessionRequest = z.strictObject({
  modality: z.enum(['VOICE', 'CHAT']),
  language: Locale,
  ai_disclosure_acknowledged: z.boolean(),
  disclosure_copy_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  store_audio: z.boolean(),
  turnstile_token: z.string().min(1).max(2048),
});
export type StartSessionRequest = z.infer<typeof StartSessionRequest>;

export const VoiceAgentProfile = z.enum(['NO_AUDIO', 'QA_AUDIO_30D']);
export type VoiceAgentProfile = z.infer<typeof VoiceAgentProfile>;

/**
 * Where the browser's voice client connects (ADR-S-T7-24): derived server-side from the ElevenLabs workspace residency the core talks to, so
 * the client maps it to a fixed set of hosts (never a URL from the server) and the edge CSP carries exactly one of the two sets.
 */
export const VoiceRegion = z.enum(['GLOBAL', 'EU']);
export type VoiceRegion = z.infer<typeof VoiceRegion>;

// ---- slot catalog (every value the matcher reads, validated per key) ----------------------------------

const Pct = z.number().min(0).max(100);

export const SLOT_SCHEMAS = {
  diploma_country: Iso2,
  diploma_type: DiplomaType,
  years_of_schooling: z.int().min(9).max(20),
  diploma_status: z.enum(['ISSUED', 'IN_PROGRESS']),
  expected_diploma_month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  prior_instruction_language: z.enum(['az', 'ru', 'en', 'tr']),
  prior_emi_pct: z.int().min(0).max(100),
  prior_field_code: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Z0-9_]+$/),
  gpa_normalized_100: Pct,
  math_grade_100: Pct,
  target_degree: DegreeLevel,
  target_season: AdmissionSeason,
  target_fields: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
  preferred_countries: z.array(Iso2).max(10),
  instruction_languages: z
    .array(z.string().regex(/^[a-z]{2}$/))
    .min(1)
    .max(5),
  annual_budget_eur: z.int().min(0).max(1_000_000),
  open_to_scholarships: z.boolean(),
  household_income_under_25k_eur: z.enum(['YES', 'NO', 'UNKNOWN']),
  monthly_living_budget_eur: z.int().min(0).max(100_000),
  exams: z.array(ApplicantExam).max(20),
  unstructured_preferences: z.array(z.string().trim().min(1).max(500)).max(10),
} as const;

export type SlotKey = keyof typeof SLOT_SCHEMAS;
export const SlotKey = z.enum(Object.keys(SLOT_SCHEMAS) as [SlotKey, ...SlotKey[]]);

/** ENG-T3 §4.3 mandatory matching slots (`expected_diploma_month` joins them when IN_PROGRESS). */
export const MANDATORY_SLOTS: readonly SlotKey[] = [
  'diploma_country',
  'diploma_type',
  'years_of_schooling',
  'diploma_status',
  'prior_instruction_language',
  'prior_emi_pct',
  'prior_field_code',
  'gpa_normalized_100',
  'target_degree',
  'target_season',
  'target_fields',
  'preferred_countries',
  'annual_budget_eur',
  'open_to_scholarships',
  'household_income_under_25k_eur',
];

export const SlotPatch = z.strictObject({ key: SlotKey, value: z.unknown() }).transform((p, ctx) => {
  const parsed = SLOT_SCHEMAS[p.key].safeParse(p.value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message, path: ['value', ...issue.path] });
    }
    return z.NEVER;
  }
  const value: unknown = parsed.data;
  return { key: p.key, value };
});
export type SlotPatch = z.infer<typeof SlotPatch>;

export const PatchSlotsRequest = z.strictObject({ slots: z.array(SlotPatch).min(1).max(25) });

export const ChatTurnRequest = z.strictObject({ text: z.string().trim().min(1).max(2_000) });

// ---- response shapes (the browser mirrors these: one definition, parsed in the intake ITs) ----------------------------------------

export const SlotSource = z.enum(['STT', 'CHAT', 'USER_EDITED']);
export const SlotView = z.strictObject({ key: SlotKey, value: z.unknown(), source: SlotSource });
export type SlotView = z.infer<typeof SlotView>;

/** `POST /intake/sessions` for a CHAT session (201). */
export const StartChatSessionResponse = z.strictObject({
  session_id: z.uuid(),
  opening_line: z.string().min(1),
});
/** `POST /intake/sessions` for a VOICE session (201); an idempotent replay answers the same body without `conversation_token`. */
export const StartVoiceSessionResponse = z.strictObject({
  session_id: z.uuid(),
  conversation_token: z.string().min(1),
  voice_agent_profile: VoiceAgentProfile,
  slot_expires_at: z.iso.datetime(),
  voice_region: VoiceRegion,
  /** The cap of the fixed-duration vendor agent this call runs on (480 FREE / 435 RETRY / 465 BONUS). */
  max_duration_seconds: z.int().min(60).max(900),
});
export const StartVoiceSessionReplay = StartVoiceSessionResponse.omit({ conversation_token: true });
export const StartSessionResponse = z.union([StartVoiceSessionResponse, StartChatSessionResponse]);
export type StartSessionResponse = z.infer<typeof StartSessionResponse>;

/** `GET /intake/sessions/:id`. */
export const IntakeSessionView = z.strictObject({
  session_id: z.uuid(),
  modality: z.enum(['WEBRTC_VOICE', 'TEXT_CHAT', 'HYBRID']),
  language: Locale,
  status: z.enum(['ACTIVE', 'COMPLETED', 'ABANDONED']),
  voice_agent_profile: VoiceAgentProfile.nullable(),
  store_audio: z.boolean(),
  current_slots: z.array(SlotView),
  completeness_pct: z.number().min(0).max(100),
});
export type IntakeSessionView = z.infer<typeof IntakeSessionView>;

/** `POST /intake/sessions/:id/messages`: `reply` is null (and `reply_withheld` carries the reason) when the claim validator withheld it. */
export const ChatTurnResponse = z.strictObject({
  reply: z.string().nullable(),
  reply_withheld: z.string().nullable(),
  turn: z.int().min(1),
  slot_patches: z.array(z.strictObject({ key: z.string(), value: z.unknown() })),
  rejected_patches: z.array(z.strictObject({ key: z.string(), reason: z.string() })),
  current_slots: z.array(SlotView),
  completeness_pct: z.number().min(0).max(100),
});
export type ChatTurnResponse = z.infer<typeof ChatTurnResponse>;

/** `PATCH /intake/sessions/:id/slots`. */
export const PatchSlotsResponse = z.strictObject({
  current_slots: z.array(SlotView),
  completeness_pct: z.number().min(0).max(100),
});
export type PatchSlotsResponse = z.infer<typeof PatchSlotsResponse>;

/** `POST /intake/sessions/:id/complete`. */
export const CompleteIntakeResponse = z.strictObject({
  profile_status: z.literal('PROFILE_READY'),
  profile_version: z.int().min(1),
  match_count: z.int().min(0),
});
export type CompleteIntakeResponse = z.infer<typeof CompleteIntakeResponse>;

/** RTE-intake.chat output (untrusted: every patch is re-validated against the slot catalog). */
export const IntakeChatResult = z.strictObject({
  reply: z.string().min(1).max(1_500),
  slot_patches: z.array(z.strictObject({ key: z.string(), value: z.unknown() })).max(25),
});
export type IntakeChatResult = z.infer<typeof IntakeChatResult>;

/** RTE-intake.extract_slots output (post-call transcript fallback; patches re-validated). */
export const ExtractSlotsResult = z.strictObject({
  slot_patches: z.array(z.strictObject({ key: z.string(), value: z.unknown() })).max(25),
});
export type ExtractSlotsResult = z.infer<typeof ExtractSlotsResult>;

// ---- ElevenLabs webhooks ------------------------------------------------------------------------------

/** Server-tool call: ElevenLabs fills `conversation_id` (system variable); binding is resolved server-side. */
export const VoiceToolCall = z.strictObject({
  conversation_id: z.string().min(1).max(128),
  slots: z
    .array(z.strictObject({ key: z.string(), value: z.unknown() }))
    .max(25)
    .optional(),
});
export type VoiceToolCall = z.infer<typeof VoiceToolCall>;

/** Post-call webhook (`post_call_transcription`); unknown vendor members are tolerated but never read. */
export const ElevenLabsPostCall = z.object({
  type: z.string(),
  event_timestamp: z.number().optional(),
  data: z.object({
    conversation_id: z.string().min(1).max(128),
    status: z.string().optional(),
    metadata: z.object({ call_duration_secs: z.number().min(0) }).loose(),
    analysis: z
      .object({
        data_collection_results: z.record(z.string(), z.object({ value: z.unknown() }).loose()).optional(),
      })
      .loose()
      .optional(),
    transcript: z
      .array(z.object({ role: z.string(), message: z.string().nullable().optional() }).loose())
      .optional(),
    conversation_initiation_client_data: z
      .object({ dynamic_variables: z.record(z.string(), z.unknown()).optional() })
      .loose()
      .optional(),
  }),
});
export type ElevenLabsPostCall = z.infer<typeof ElevenLabsPostCall>;
