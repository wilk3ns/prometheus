import { apiPath } from '@prometheus/api-client';
import type {
  ChatTurnResponse,
  CompleteIntakeResponse,
  IntakeSessionView,
  PatchSlotsResponse,
  SlotKey,
  SlotView,
  StartChatSessionResponse,
  StartVoiceSessionReplay,
  StartVoiceSessionResponse,
} from '@prometheus/contracts';
import { ENTRIES, type CopyKey } from '@prometheus/copy/strings';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { session } from '../session/app-session';
import type { z } from 'zod';
import type { SlotMap } from './slots';

/**
 * The `/api/v1/intake/*` calls of the intake (ENG-T3 §4, apps/core modules/intake/http/routes.ts). Answer types are the contracts response
 * schemas the core's intake ITs parse (packages/contracts intake.ts): one definition, imported as types only (no schema code in the
 * chunk). Session start, chat turns and completion carry an Idempotency-Key the server deduplicates; the client never chooses a budget, a
 * quota or a slot's validity.
 * R4b N-M: `PATCH /slots` and `POST /feedback` carry none on purpose: their routes are not `idempotent: true` server-side, PATCH has set
 * semantics (replaying the same values leaves the same slots), and the feedback send is busy-guarded and bound to a single-use prompt
 * token (a replay is refused by the server, never counted twice).
 */

export type VoiceDisclosureKey = 'intake.voice.ai_banner' | 'intake.voice.qa_audio_banner';
export type DisclosureKey = 'intake.chat.ai_banner' | VoiceDisclosureKey;

/** The SHA-256 of the COPY-U1 text the person is shown, which the server checks against its own copy of the banner (B3). */
export function disclosureSha(locale: UiLocale, key: DisclosureKey): string {
  const entry = ENTRIES[key satisfies CopyKey];
  if (entry === undefined) throw new Error(`no COPY-U1 entry ${key}`);
  return entry.sha256[locale];
}

/**
 * A fresh mint carries the single-use `conversation_token`; an idempotent replay of the same request answers without it (the token is
 * never re-issued), which the controller treats as "voice unavailable" rather than reconnecting with nothing.
 */
export type StartedVoice =
  z.infer<typeof StartVoiceSessionResponse> | z.infer<typeof StartVoiceSessionReplay>;
export type StartedChat = z.infer<typeof StartChatSessionResponse>;
type StoredSlot = SlotView;
export type SessionView = IntakeSessionView;
export type ChatTurn = ChatTurnResponse;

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

/**
 * R4b M-12: the request is built from the ONE disclosure decision the screen renders (`controller.disclosureKey`): `store_audio` is true
 * exactly when the QA-audio banner is the one shown, and the hash is that banner's, so the consent evidence names the text seen.
 */
export function startVoice(args: {
  readonly locale: UiLocale;
  readonly disclosure: VoiceDisclosureKey;
  readonly turnstile: string;
}): Promise<StartedVoice> {
  return session.api.post<StartedVoice>(
    apiPath`/api/v1/intake/sessions`,
    {
      modality: 'VOICE',
      language: args.locale,
      ai_disclosure_acknowledged: true,
      disclosure_copy_sha256: disclosureSha(args.locale, args.disclosure),
      store_audio: args.disclosure === 'intake.voice.qa_audio_banner',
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

export const patchSlot = (id: string, slot: SlotKey, value: unknown): Promise<PatchSlotsResponse> =>
  session.api.patch(apiPath`/api/v1/intake/sessions/${id}/slots`, { slots: [{ key: slot, value }] });

export const complete = (id: string): Promise<CompleteIntakeResponse> =>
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
