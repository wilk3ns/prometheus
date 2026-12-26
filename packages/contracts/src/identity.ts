import { z } from 'zod';
import { Iso2, IsoDate } from './wiki.js';

/** ENG-T3 §3 identity DTOs (request bodies are strict: unknown members are rejected). */

export const Locale = z.enum(['az', 'ru', 'en']);
export type Locale = z.infer<typeof Locale>;

export const OidcProvider = z.enum(['GOOGLE', 'APPLE']);
export type OidcProvider = z.infer<typeof OidcProvider>;

const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, { message: 'must be lower-case hex SHA-256' });
const TurnstileToken = z.string().min(1).max(2048);

export const NonceRequest = z.strictObject({ provider: OidcProvider });
export const NonceResponse = z.strictObject({ nonce: z.string(), expires_at: z.iso.datetime() });

export const OidcSignInRequest = z.strictObject({
  id_token: z.string().min(1).max(8192),
  turnstile_token: TurnstileToken,
});

export const EmailStartRequest = z.strictObject({
  email: z.email().max(254),
  turnstile_token: TurnstileToken,
  preferred_language: Locale,
});
export const EmailStartResponse = z.strictObject({ challenge_expires_at: z.iso.datetime() });

export const EmailVerifyRequest = z.union([
  z.strictObject({ email: z.email().max(254), otp: z.string().regex(/^\d{6}$/) }),
  z.strictObject({ magic_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
]);

export const RefreshRequest = z.strictObject({ refresh_token: z.string().min(1).max(256).optional() });

/**
 * `GET /api/v1/auth/session`: the side-effect-free "is this browser signed in" probe of the app shell's boot (a signed-out visitor is a 200, not a 401 the console logs). It never rotates, never revokes, never
 * sets a cookie and carries no token: a boolean, nothing else.
 */
export const SessionProbeResponse = z.strictObject({ signed_in: z.boolean() });
export type SessionProbeResponse = z.infer<typeof SessionProbeResponse>;

export const SessionTokens = z.strictObject({
  access_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.int(),
  /**
   * JSON fallback of the HttpOnly `__Host-prom_rt` cookie for pure-API clients / tests (ENG-T3 §3.1). A request that carries an `Origin` header is a
   * browser's: its refresh token stays in the cookie and is OMITTED here (ADR-S-T7-07).
   */
  refresh_token: z.string().optional(),
  applicant_id: z.uuid(),
  profile_completed: z.boolean(),
});
export type SessionTokens = z.infer<typeof SessionTokens>;

export const SessionView = z.strictObject({
  id: z.uuid(),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
  current: z.boolean(),
  user_agent_summary: z.string().nullable(),
});

export const ConsentKind = z.enum([
  'TERMS_PRIVACY',
  'NON_EU_CONFIRM',
  'MINOR_NOTICE',
  'AI_VOICE_DISCLOSURE',
  'AI_CHAT_DISCLOSURE',
  'VOICE_QA_AUDIO_30D',
  'MARKETING_TELEGRAM',
  'MARKETING_WHATSAPP',
  'MARKETING_EMAIL',
]);
export type ConsentKind = z.infer<typeof ConsentKind>;

export const ConsentEntry = z.strictObject({
  kind: ConsentKind,
  copy_key: z.string().min(1).max(128),
  copy_sha256: Sha256Hex,
});
export type ConsentEntry = z.infer<typeof ConsentEntry>;

/** `\p{Script=Latin}` names (az Latin letters ə ş ç ğ ı ö ü included), spaces, hyphen, apostrophe, dot. */
export const FullNameLatin = z
  .string()
  .trim()
  .min(2)
  .max(200)
  .regex(/^\p{Script=Latin}[\p{Script=Latin} .'-]*$/u, { message: 'must be written in Latin script' });

export const ProfileCompletionRequest = z.strictObject({
  full_name_latin: FullNameLatin,
  dob: IsoDate,
  citizenship_country: Iso2,
  residence_country: Iso2,
  preferred_language: Locale,
  consents: z.array(ConsentEntry).min(2).max(8),
  minor_notice_ack: z.strictObject({ copy_sha256: Sha256Hex }).optional(),
  marketing_opt_in: z
    .strictObject({
      telegram: z.boolean().default(false),
      whatsapp: z.boolean().default(false),
      email: z.boolean().default(false),
    })
    .optional(),
});
export type ProfileCompletionRequest = z.infer<typeof ProfileCompletionRequest>;

export const ProfileUpdateRequest = z
  .strictObject({
    full_name_latin: FullNameLatin.optional(),
    phone_e164: z
      .string()
      .regex(/^\+[1-9]\d{6,14}$/)
      .nullable()
      .optional(),
    preferred_language: Locale.optional(),
    preferred_channel: z.enum(['EMAIL', 'TELEGRAM', 'WHATSAPP']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' });
export type ProfileUpdateRequest = z.infer<typeof ProfileUpdateRequest>;

/** Marketing consents may be granted or withdrawn after sign-up; withdrawal re-binds the shown copy hash. */
export const MarketingConsentKind = z.enum(['MARKETING_TELEGRAM', 'MARKETING_WHATSAPP', 'MARKETING_EMAIL']);
export type MarketingConsentKind = z.infer<typeof MarketingConsentKind>;

export const AccountConsentsRequest = z.strictObject({
  locale: Locale,
  consents: z
    .array(
      z.strictObject({
        kind: MarketingConsentKind,
        granted: z.boolean(),
        copy_key: z.string().min(1).max(128),
        copy_sha256: Sha256Hex,
      }),
    )
    .min(1)
    .max(3),
});
export type AccountConsentsRequest = z.infer<typeof AccountConsentsRequest>;

/** `PATCH /api/v1/me/privacy`: the one analytics switch of the student (the telemetry engine only reads it). */
export const PrivacyPatchRequest = z.strictObject({ analytics_opt_out: z.boolean() });
export type PrivacyPatchRequest = z.infer<typeof PrivacyPatchRequest>;

/**
 * `POST /api/v1/me/minor-notice/ack` (ENG-T8 M-10): the student acknowledges the minor notice a correction of their profile made necessary. `copy_sha256` binds the exact text shown
 * (`minor_notice_copy_sha256` of `GET /profile/completion?locale=`). Safe to repeat: with nothing pending it answers the same.
 */
export const MinorNoticeAckRequest = z.strictObject({ locale: Locale, copy_sha256: Sha256Hex });
export type MinorNoticeAckRequest = z.infer<typeof MinorNoticeAckRequest>;
export const MinorNoticeAckResponse = z.strictObject({ minor_reack_required: z.literal(false) });
export type MinorNoticeAckResponse = z.infer<typeof MinorNoticeAckResponse>;

/**
 * `GET /api/v1/me`: the account state the student shell shows on every screen (no profile gate: the deletion banner and the analytics switch belong to
 * the person). `deletion.pending` is the paused-or-requested erasure `POST /account/delete-cancel` withdraws; `requested_at` starts the GDPR Art. 12(3) clock.
 */
export const MeView = z.strictObject({
  applicant_id: z.uuid(),
  profile_completed: z.boolean(),
  /** The stored flag (negative polarity); the Settings toggle shows its negation (`ON` = `analytics_opt_out: false`). */
  analytics_opt_out: z.boolean(),
  deletion: z.strictObject({ pending: z.boolean(), requested_at: z.iso.datetime().nullable() }),
  /** ENG-T8 M-10: an ops correction made the student a minor. Until `POST /me/minor-notice/ack`, every quote and order answers `PROFILE_COMPLETION_REQUIRED`. */
  minor_reack_required: z.boolean(),
});
export type MeView = z.infer<typeof MeView>;

/** ENG-T7 M-B5 (4) `GET|DELETE /api/v1/account/telegram-link`: whether the account has a Telegram chat linked, and since when. The chat id never leaves the server. */
export const TelegramLinkState = z.strictObject({
  linked: z.boolean(),
  linked_at: z.iso.datetime().nullable(),
});
export type TelegramLinkState = z.infer<typeof TelegramLinkState>;

/** `GET|PUT /api/v1/profile`, `PUT /profile/completion`: the applicant's own profile (the response of every profile read and write). */
export const ProfileView = z.strictObject({
  id: z.uuid(),
  full_name_latin: z.string().nullable(),
  personal_email: z.string(),
  phone_e164: z.string().nullable(),
  dob: IsoDate.nullable(),
  citizenship_country: Iso2.nullable(),
  residence_country: Iso2.nullable(),
  preferred_language: Locale,
  preferred_channel: z.enum(['EMAIL', 'TELEGRAM', 'WHATSAPP']),
  status: z.enum([
    'PROFILE_INCOMPLETE',
    'INTAKE_IN_PROGRESS',
    'PROFILE_READY',
    'ACTIVE_APPLICANT',
    'OFFBOARDED',
  ]),
  profile_version: z.int().min(0),
  profile_completed_at: z.iso.datetime().nullable(),
});
export type ProfileView = z.infer<typeof ProfileView>;

/** One consent the Profile Gate shows: its kind and the COPY-U1 key and SHA-256 the answer must bind (the text itself is rendered from `@prometheus/copy`). */
export const ConsentDescriptor = z.strictObject({
  kind: ConsentKind,
  copy_key: z.string().min(1).max(128),
  copy_sha256: Sha256Hex,
});
export type ConsentDescriptor = z.infer<typeof ConsentDescriptor>;

/** `GET /api/v1/profile/completion?locale=`: what the 3-step Profile Gate renders (prefill, the required and optional consents, the minor notice to bind). */
export const ProfileCompletionForm = z.strictObject({
  locale: Locale,
  profile_completed: z.boolean(),
  prefill: z.strictObject({
    full_name_latin: z.string().nullable(),
    personal_email: z.string(),
    preferred_language: Locale,
  }),
  required_consents: z.array(ConsentDescriptor),
  optional_consents: z.array(ConsentDescriptor),
  minor_notice_copy_key: z.string().min(1),
  minor_notice_copy_sha256: Sha256Hex,
});
export type ProfileCompletionForm = z.infer<typeof ProfileCompletionForm>;

export const DeleteAccountRequest = z.strictObject({ confirm: z.literal(true) });
