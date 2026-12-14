import { apiPath } from '@prometheus/api-client';
import type { SlotKey } from '@prometheus/contracts';
import { ENTRIES, type CopyKey } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { session } from '../session/app-session';
import type { SlotMap } from './slots';

/**
 * The `/api/v1/intake/*` calls of the intake (ENG-T3 §4, apps/core modules/intake/http/routes.ts). Types mirror the core's answers
 * (no contracts response schema exists for them: CONTRACT_GAP, hand-back). Every mutation carries an Idempotency-Key the server
 * deduplicates; the client never chooses a budget, a quota or a slot's validity.
 */

export type DisclosureKey =
  'intake.chat.ai_banner' | 'intake.voice.ai_banner' | 'intake.voice.qa_audio_banner';

/** The SHA-256 of the COPY-U1 text the person is shown, which the server checks against its own copy of the banner (B3). */
export function disclosureSha(locale: UiLocale, key: DisclosureKey): string {
  const entry = ENTRIES[key satisfies CopyKey];
  if (entry === undefined) throw new Error(`no COPY-U1 entry ${key}`);
  return entry.sha256[locale];
}

export interface StartedVoice {
  readonly session_id: string;
  readonly conversation_token: string;
  readonly voice_agent_profile: 'NO_AUDIO' | 'QA_AUDIO_30D';
  readonly slot_expires_at: string;
}
export interface StartedChat {
  readonly session_id: string;
  readonly opening_line: string;
}

interface StoredSlot {
  readonly key: SlotKey;
  readonly value: unknown;
  readonly source: string;
}

export interface SessionView {
  readonly session_id: string;
  readonly modality: 'WEBRTC_VOICE' | 'TEXT_CHAT';
  readonly status: 'ACTIVE' | 'COMPLETED' | 'ABANDONED';
  readonly current_slots: readonly StoredSlot[];
  readonly completeness_pct: number;
}

export interface ChatTurn {
  readonly reply: string | null;
  readonly reply_withheld: string | null;
  readonly slot_patches: readonly { readonly key: SlotKey; readonly value: unknown }[];
  readonly current_slots: readonly StoredSlot[];
  readonly completeness_pct: number;
}

export interface MatchRow {
  readonly match_id: string;
  readonly fit_tier: 'ELIGIBLE_NOW' | 'CONDITIONAL' | 'REACH';
  readonly program_name_en: string;
  readonly university_name_en: string;
  readonly country_iso2: string;
  readonly city_name_en: string | null;
  readonly tuition_annual_eur: number | null;
}

export const toSlotMap = (slots: readonly StoredSlot[]): SlotMap =>
  Object.fromEntries(slots.map((s) => [s.key, s.value]));

const key = (): string => crypto.randomUUID();

export function startVoice(args: {
  readonly locale: UiLocale;
  readonly storeAudio: boolean;
  readonly turnstile: string;
}): Promise<StartedVoice> {
  const banner: DisclosureKey = args.storeAudio ? 'intake.voice.qa_audio_banner' : 'intake.voice.ai_banner';
  return session.api.post<StartedVoice>(
    apiPath`/api/v1/intake/sessions`,
    {
      modality: 'VOICE',
      language: args.locale,
      ai_disclosure_acknowledged: true,
      disclosure_copy_sha256: disclosureSha(args.locale, banner),
      store_audio: args.storeAudio,
      turnstile_token: args.turnstile,
    },
    { idempotencyKey: key() },
  );
}

export function startChat(args: {
  readonly locale: UiLocale;
  readonly turnstile: string;
}): Promise<StartedChat> {
  return session.api.post<StartedChat>(
    apiPath`/api/v1/intake/sessions`,
    {
      modality: 'CHAT',
      language: args.locale,
      ai_disclosure_acknowledged: true,
      disclosure_copy_sha256: disclosureSha(args.locale, 'intake.chat.ai_banner'),
      store_audio: false,
      turnstile_token: args.turnstile,
    },
    { idempotencyKey: key() },
  );
}

export const readSession = (id: string): Promise<SessionView> =>
  session.api.get<SessionView>(apiPath`/api/v1/intake/sessions/${id}`);

export const chatTurn = (id: string, text: string): Promise<ChatTurn> =>
  session.api.post<ChatTurn>(
    apiPath`/api/v1/intake/sessions/${id}/messages`,
    { text },
    { idempotencyKey: key() },
  );

export const patchSlot = (
  id: string,
  slot: SlotKey,
  value: unknown,
): Promise<{ readonly current_slots: readonly StoredSlot[] }> =>
  session.api.patch(apiPath`/api/v1/intake/sessions/${id}/slots`, { slots: [{ key: slot, value }] });

export const complete = (id: string): Promise<{ readonly match_count: number }> =>
  session.api.post(apiPath`/api/v1/intake/sessions/${id}/complete`, undefined, { idempotencyKey: key() });

export const listMatches = (): Promise<{ readonly matches: readonly MatchRow[] }> =>
  session.api.get(apiPath`/api/v1/matches`);

/**
 * Asks for the microphone BEFORE a voice session is minted (the free call is reserved at mint): `granted` (the stream is closed again
 * at once; the voice SDK opens its own), `blocked` (refused, missing, or no media API: an in-app browser).
 */
export async function microphoneAccess(): Promise<'granted' | 'blocked'> {
  if (typeof navigator.mediaDevices?.getUserMedia !== 'function') return 'blocked';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return 'granted';
  } catch {
    return 'blocked';
  }
}

/** Instagram / TikTok / Facebook in-app browsers restrict the microphone (the mockup's own detection, call.js). */
export const inAppBrowser = (): boolean =>
  /Instagram|FBAN|FBAV|Musical_ly|BytedanceWebview|TikTok/i.test(navigator.userAgent || '');

/**
 * docs/11 feedback on the intake (subject `VOICE_INTAKE`, the session as target; the mockup's summary footer). The prompt is offered
 * only when `POST /feedback/eligibility` answers `eligible` with a signed token (U-3); the answer carries codes, a scrubbed route and the
 * person's own note, nothing else.
 */
export async function feedbackPrompt(sessionId: string, signal: AbortSignal): Promise<string | null> {
  const answer = await session.api.post<unknown>(
    apiPath`/api/v1/feedback/eligibility`,
    { subject_type: 'VOICE_INTAKE', target_id: sessionId, surface_code: 'intake.summary' },
    { signal },
  );
  const record = typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {};
  const prompt = record['prompt'];
  const token =
    typeof prompt === 'object' && prompt !== null ? (prompt as Record<string, unknown>)['token'] : undefined;
  return record['eligible'] === true &&
    typeof token === 'string' &&
    token.length >= 40 &&
    token.length <= 1024
    ? token
    : null;
}

export async function sendFeedback(body: {
  readonly prompt: string;
  readonly sentiment: 'UP' | 'DOWN';
  readonly reason_codes?: readonly string[];
  readonly comment?: string;
  readonly route: string;
}): Promise<void> {
  await session.api.post(apiPath`/api/v1/feedback`, body);
}
