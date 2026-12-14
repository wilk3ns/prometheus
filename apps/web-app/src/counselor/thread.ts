import { ApiProblemError, apiPath, failureView } from '@prometheus/api-client';
import type { FeedbackSentiment } from '@prometheus/contracts';
import { signal } from '@preact/signals';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { onForget, sessionEpoch, sessionSignal, stillCurrent } from '../forget';
import { session } from '../session/app-session';

/**
 * The counselor conversation (docs/05 unified web / Telegram thread):
 *  - HISTORY: `GET /api/v1/counselor/messages` (builder 6240441; STUDENT / AI / STAFF / SYSTEM, sources, cursor) loads the newest page on
 *    mount, so the thread survives a reload, and is re-read while a human takeover is active (M-B5 H-6: a staff reply delivered WEB_ONLY to a
 *    student without Telegram exists only here);
 *  - LIVE: this tab's questions and answers (`POST /api/v1/counselor/messages`), each with its own Idempotency-Key, so a retry returns the
 *    stored reply; the feedback prompt arrives with the POST answer only.
 * Everything is held in memory only (no storage) and dropped on sign-out. Every text (model, staff, sources) is rendered as text, never HTML.
 * M-B5 H-7: every request is bound to the session that sent it (`sessionSignal`, aborted at sign-out) and its answer is written only while
 * that session is still the tab's (`stillCurrent`): an answer that outlives a sign-out never reaches the next account's thread.
 * M-B5 M-37: one conversation, ordered by the SERVER's clock: a live turn takes the `created_at` of its own server copy once a re-read
 * returns it (a live answer follows its question); a turn the server has not returned yet stays at the end, in the order it was sent.
 */
export interface HistoryMessage {
  readonly id: string;
  readonly role: 'STUDENT' | 'AI' | 'STAFF' | 'SYSTEM';
  readonly channel: 'WEB' | 'TELEGRAM' | 'OPS_CONSOLE';
  readonly text: string;
  readonly is_ai_generated: boolean;
  readonly claim_validator_result: string;
  readonly sources: readonly { readonly kind: string; readonly node_id: string; readonly version: number }[];
  readonly created_at: string;
}
interface HistoryPage {
  readonly messages: readonly HistoryMessage[];
  readonly next_before: string | null;
  /** M-38 (builder, pending: `takeover: { active }`): whether a human takeover is active now; used only when the field is present. */
  readonly takeover?: unknown;
}

/** The server's conversation, oldest first (the route answers newest first). */
export const history = signal<readonly HistoryMessage[]>([]);
export const historyState = signal<'idle' | 'loading' | 'ready' | 'failed'>('idle');
/** Ids present when this tab's live turns began: a later WEB student/AI message is this tab's own (already drawn live). */
let seenAtLoad = new Set<string>();
export const HISTORY_PAGE = 50;
/** How often the thread is re-read while a human takeover is active. */
export const TAKEOVER_POLL_MS = 8000;

/** The server's takeover flag from the last page read, or null while the route does not send one (M-38). */
export const serverTakeover = signal<boolean | null>(null);
/** The server `created_at` of each live turn, once a re-read returned its server copy (M-37). */
const liveAt = new Map<string, string>();

/** Loads the newest page (first call), or merges new messages (a poll): a later WEB STUDENT/AI message is this tab's live turn, not added twice. */
export async function refreshHistory(): Promise<void> {
  const first = historyState.value === 'idle' || historyState.value === 'failed';
  const epoch = sessionEpoch();
  if (first) historyState.value = 'loading';
  try {
    const page = await session.api.get<HistoryPage>(
      apiPath`/api/v1/counselor/messages?limit=${HISTORY_PAGE}`,
      { signal: sessionSignal() },
    );
    // H-7: the session that asked has ended: this answer is another account's, never written
    if (!stillCurrent(epoch)) return;
    const flag =
      typeof page.takeover === 'object' && page.takeover !== null
        ? (page.takeover as { readonly active?: unknown }).active
        : undefined;
    serverTakeover.value = typeof flag === 'boolean' ? flag : null;
    const fresh = [...page.messages].reverse();
    if (first) {
      history.value = fresh;
      seenAtLoad = new Set(fresh.map((m) => m.id));
      historyState.value = 'ready';
      return;
    }
    anchorLiveTurns(fresh.filter((m) => !seenAtLoad.has(m.id)));
    const known = new Set(history.value.map((m) => m.id));
    const added = fresh.filter(
      (m) =>
        !known.has(m.id) &&
        !seenAtLoad.has(m.id) &&
        // this tab's own web question and its answer are already on screen as live turns
        !((m.role === 'STUDENT' || m.role === 'AI') && m.channel === 'WEB'),
    );
    if (added.length > 0) history.value = [...history.value, ...added];
  } catch {
    if (first && stillCurrent(epoch)) historyState.value = 'failed';
  }
}

/** M-37: each live question takes the server time of its own copy (same text, in order); its live answer follows it. */
function anchorLiveTurns(serverNew: readonly HistoryMessage[]): void {
  const copies = serverNew.filter((m) => m.role === 'STUDENT' && m.channel === 'WEB');
  let next = 0;
  for (const turn of thread.value) {
    if (turn.role !== 'student') continue;
    if (liveAt.has(turn.id)) {
      const at = liveAt.get(turn.id);
      const i = copies.findIndex((m, k) => k >= next && m.created_at === at);
      if (i >= 0) next = i + 1;
      continue;
    }
    const i = copies.findIndex((m, k) => k >= next && m.text === turn.text);
    if (i < 0) break; // later questions are not on the server page yet
    liveAt.set(turn.id, copies[i]?.created_at ?? '');
    next = i + 1;
  }
}

/** One entry of the conversation as drawn: a server message or a live turn, in the server's order (M-37). */
export type Entry =
  | { readonly kind: 'history'; readonly key: string; readonly message: HistoryMessage }
  | { readonly kind: 'live'; readonly key: string; readonly turn: Turn };

export function conversation(past: readonly HistoryMessage[], turns: readonly Turn[]): readonly Entry[] {
  const rows: { readonly at: number; readonly seq: number; readonly entry: Entry }[] = [];
  past.forEach((message, i) => {
    rows.push({
      at: Date.parse(message.created_at),
      seq: i,
      entry: { kind: 'history', key: message.id, message },
    });
  });
  let anchor = Number.POSITIVE_INFINITY;
  turns.forEach((turn, i) => {
    if (turn.role === 'student') {
      const at = liveAt.get(turn.id);
      anchor = at === undefined ? Number.POSITIVE_INFINITY : Date.parse(at);
    }
    // an answer (or a failed ask) sits right after its question: same instant, later sequence
    rows.push({ at: anchor, seq: past.length + i, entry: { kind: 'live', key: turn.id, turn } });
  });
  return rows.sort((a, b) => (a.at === b.at ? a.seq - b.seq : a.at < b.at ? -1 : 1)).map((r) => r.entry);
}

/**
 * Is a human takeover active? The server's newest word when the route sends the flag (M-38: the last page read, or the last answer,
 * whichever came later: M-39); otherwise this tab's latest live answer said so, or the newest message of the conversation is the team's.
 */
export function takeoverActive(): boolean {
  if (serverTakeover.value !== null) return serverTakeover.value;
  const live = [...thread.value].reverse().find((t) => t.role === 'ai');
  if (live?.role === 'ai' && live.takeover) return true;
  const last = history.value.at(-1);
  return last?.role === 'STAFF';
}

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
      /** The server's flag: a model wrote it (a takeover answer carries none). */
      readonly ai: boolean;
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
  history.value = [];
  historyState.value = 'idle';
  serverTakeover.value = null;
  seenAtLoad = new Set();
  liveAt.clear();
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
  const epoch = sessionEpoch();
  try {
    const answer = await session.api.post<CounselorReply>(
      apiPath`/api/v1/counselor/messages`,
      { message: question },
      { idempotencyKey: key, signal: sessionSignal() },
    );
    // H-7: the answer of a session that has ended is never written into the next one's thread
    if (!stillCurrent(epoch)) return;
    // M-39: the newest word on the takeover is this answer: a takeover that started after the page was read starts the polling
    if (serverTakeover.value !== null) serverTakeover.value = answer.human_takeover;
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
        ai: answer.is_ai_generated,
      },
    ];
  } catch (failure) {
    if (stillCurrent(epoch))
      thread.value = [...thread.value, { id: nextId(), role: 'error', question, key, failure }];
  } finally {
    if (stillCurrent(epoch)) sending.value = false;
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
  const epoch = sessionEpoch();
  try {
    await session.api.post(
      apiPath`/api/v1/feedback`,
      {
        prompt: turn.prompt,
        sentiment,
        ...(sentiment === 'DOWN' && turn.chips.length > 0 ? { reason_codes: turn.chips.slice(0, 4) } : {}),
      },
      { signal: sessionSignal() },
    );
    if (stillCurrent(epoch)) patch(id, (t) => (t.role === 'ai' ? { ...t, feedback: 'saved' } : t));
  } catch {
    // an optional answer never becomes an error screen: the row returns to where it was
    if (stillCurrent(epoch)) patch(id, (t) => (t.role === 'ai' ? { ...t, feedback: previous } : t));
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
