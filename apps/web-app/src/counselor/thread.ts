import { ApiProblemError, apiPath, failureView } from '@prometheus/api-client';
import type { FeedbackSentiment } from '@prometheus/contracts';
import { signal } from '@preact/signals';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { onForget } from '../forget';
import { session } from '../session/app-session';

/**
 * The counselor thread of this tab (`POST /api/v1/counselor/messages`, T6 M-B1): held in memory only (no storage; there is no history route,
 * so a reload starts a fresh thread, CONTRACT_GAP), and dropped on sign-out. The reply is model text that passed the server's claim
 * validator: rendered as text only. Each question carries its own Idempotency-Key, so a retry of the same question returns the stored reply.
 */

/** The answer of `POST /counselor/messages` (no contracts response schema: CONTRACT_GAP; mirrors counselor/http/routes.ts). */
export interface CounselorReply {
  readonly reply: string | null;
  readonly is_ai_generated: boolean;
  readonly claim_validator_result: string;
  readonly ai_disclosure: string | null;
  readonly human_takeover: boolean;
  readonly _feedback_prompt?: {
    readonly token: string;
    readonly subject_type: string;
    readonly target_id: string;
    readonly surface_code: string;
    readonly expires_at: string;
  };
}

export type Turn =
  | { readonly id: string; readonly role: 'student'; readonly text: string }
  | {
      readonly id: string;
      readonly role: 'ai';
      readonly text: string | null;
      readonly takeover: boolean;
      /** The signed feedback prompt the server offered with this answer; the row is drawn only when there is one. */
      readonly prompt: string | null;
      readonly feedback: 'idle' | 'layer2' | 'sending' | 'saved';
      readonly chips: readonly string[];
      readonly human: boolean;
    }
  | {
      readonly id: string;
      readonly role: 'error';
      readonly question: string;
      readonly key: string;
      readonly failure: unknown;
    };

export const thread = signal<readonly Turn[]>([]);
export const sending = signal(false);
/** A request to open the counselor drawer (the match card's "Ask AI"); the shell opens it on narrow screens. */
export const openRequest = signal(0);

/** The server's limit (TC-19 F-12.3): longer questions are a 422; the composer says so before sending. */
export const MAX_QUESTION_CHARS = 1000;

onForget(() => {
  thread.value = [];
  sending.value = false;
});

let seq = 0;
const nextId = (): string => `t-${String((seq += 1))}`;

export function clearThread(): void {
  if (sending.value) return;
  thread.value = [];
}

function patch(id: string, change: (turn: Turn) => Turn): void {
  thread.value = thread.value.map((t) => (t.id === id ? change(t) : t));
}

/** Asks one question (or re-asks a failed one with its own key: the server answers the stored reply, never a second turn). */
export async function ask(
  text: string,
  retry?: { readonly id: string; readonly key: string },
): Promise<void> {
  const question = text.trim();
  if (question === '' || sending.value || [...question].length > MAX_QUESTION_CHARS) return;
  const key = retry?.key ?? crypto.randomUUID();
  if (retry === undefined)
    thread.value = [...thread.value, { id: nextId(), role: 'student', text: question }];
  else thread.value = thread.value.filter((t) => t.id !== retry.id);
  sending.value = true;
  try {
    const answer = await session.api.post<CounselorReply>(
      apiPath`/api/v1/counselor/messages`,
      { message: question },
      { idempotencyKey: key },
    );
    const prompt = answer._feedback_prompt?.token;
    thread.value = [
      ...thread.value,
      {
        id: nextId(),
        role: 'ai',
        text: answer.reply,
        takeover: answer.human_takeover,
        prompt: typeof prompt === 'string' && prompt.length >= 40 ? prompt : null,
        feedback: 'idle',
        chips: [],
        human: false,
      },
    ];
  } catch (failure) {
    thread.value = [...thread.value, { id: nextId(), role: 'error', question, key, failure }];
  } finally {
    sending.value = false;
  }
}

/** The quiet feedback row of one answer (docs/11; the mockup's thumbs + S7a chips): one answer per prompt, codes only. */
export function setFeedback(id: string, next: 'idle' | 'layer2'): void {
  patch(id, (t) => (t.role === 'ai' ? { ...t, feedback: next } : t));
}

export function toggleChip(id: string, code: string): void {
  patch(id, (t) => {
    if (t.role !== 'ai') return t;
    if (code === 'NEED_HUMAN_HELP')
      return { ...t, human: true, chips: t.chips.includes(code) ? t.chips : [...t.chips, code] };
    return { ...t, chips: t.chips.includes(code) ? t.chips.filter((c) => c !== code) : [...t.chips, code] };
  });
}

export async function sendFeedback(id: string, sentiment: FeedbackSentiment): Promise<void> {
  const turn = thread.value.find((t) => t.id === id);
  if (turn?.role !== 'ai' || turn.prompt === null || turn.feedback === 'sending' || turn.feedback === 'saved')
    return;
  const previous = turn.feedback;
  patch(id, (t) => (t.role === 'ai' ? { ...t, feedback: 'sending' } : t));
  try {
    await session.api.post(apiPath`/api/v1/feedback`, {
      prompt: turn.prompt,
      sentiment,
      ...(sentiment === 'DOWN' && turn.chips.length > 0 ? { reason_codes: turn.chips.slice(0, 4) } : {}),
    });
    patch(id, (t) => (t.role === 'ai' ? { ...t, feedback: 'saved' } : t));
  } catch {
    // an optional answer never becomes an error screen: the row returns to where it was
    patch(id, (t) => (t.role === 'ai' ? { ...t, feedback: previous } : t));
  }
}

/** A refusal the composer explains itself (too long); every other failure is the problem presenter's text with a Retry. */
export function isTooLong(failure: unknown): boolean {
  return failure instanceof ApiProblemError && failureView(failure).status === 422;
}

/**
 * PORT of the mockup's `askCounselorAboutProgram` (vault mockup/dashboard.js): the question a match card's "Ask AI" sends, in the mockup's
 * own words per language, with the card's university and program; it opens the drawer and asks.
 */
export function askAboutPrompt(shown: UiLocale, university: string, program: string): string {
  if (shown === 'az') return `${university} (${program}) üçün 11/12 illik qəbul və büdcə şərtlərini izah et.`;
  if (shown === 'ru') return `Объясни требования по аттестату и бюджету для ${university} (${program}).`;
  return `Explain my eligibility and fees for ${university} (${program}).`;
}

export function askAbout(shown: UiLocale, university: string, program: string): void {
  openRequest.value += 1;
  void ask(askAboutPrompt(shown, university, program));
}
