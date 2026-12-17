import { failureView } from '@prometheus/api-client';
import { useEffect, useRef, useState } from 'preact/hooks';
import { runtimeConfig } from '../config';
import { m, t } from '../i18n';
import { locale } from '../locale';
import { STUDIO_COPY } from '../portal/studio-copy';
import { TelegramLinkModal } from '../portal/TelegramLink';
import { failureText, regulated } from '../regulated';
import { SendIcon } from '../shell/icons';
import {
  MAX_QUESTION_CHARS,
  TAKEOVER_POLL_MS,
  ask,
  conversation,
  history,
  refreshHistory,
  takeoverActive,
  type HistoryMessage,
  isTooLong,
  sendFeedback,
  sending,
  setFeedback,
  thread,
  toggleChip,
  type Turn,
} from './thread';
import '../portal/mb5.css';

/** The mockup's S7a chips (dashboard.js `counselor.s7aChips`): docs/11 reason codes with the mockup's own labels. */
const CHIPS = [
  ['HALLUCINATED_OR_WRONG_FACT', 'counselor.s7aChips.0.label'],
  ['DID_NOT_ANSWER_QUESTION', 'counselor.s7aChips.1.label'],
  ['MISSING_OFFICIAL_SOURCE', 'counselor.s7aChips.2.label'],
  ['NEED_HUMAN_HELP', 'counselor.s7aChips.3.label'],
] as const;
const PROMPTS = [
  'counselor.prompts.0',
  'counselor.prompts.1',
  'counselor.prompts.2',
  'counselor.prompts.3',
] as const;

function ThumbUp() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 9.2V16.5H4a1.2 1.2 0 0 1-1.2-1.2v-4.9A1.2 1.2 0 0 1 4 9.2h2.5Z" />
      <path d="M6.5 9.2 9.4 3.4a1.6 1.6 0 0 1 2.9.9v2.9h3.4a1.6 1.6 0 0 1 1.56 1.96l-1.1 5.2a2 2 0 0 1-1.95 1.58H6.5" />
    </svg>
  );
}

function ThumbDown() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M13.5 10.8V3.5H16a1.2 1.2 0 0 1 1.2 1.2v4.9a1.2 1.2 0 0 1-1.2 1.2h-2.5Z" />
      <path d="M13.5 10.8 10.6 16.6a1.6 1.6 0 0 1-2.9-.9v-2.9H4.3a1.6 1.6 0 0 1-1.56-1.96l1.1-5.2A2 2 0 0 1 5.79 4.06h7.71" />
    </svg>
  );
}

/**
 * The counselor rail's body and composer: PORT of vault mockup/dashboard.html `#counselorBody` (`.counselor-empty` with title, sub and the
 * `.counselor-prompts` chips; `.counselor-thread` of `.chat-msg` bubbles) and `#counselorForm`, with dashboard.js `renderCounselor`'s quiet
 * feedback row (`.chat-fb-row` thumbs, `.fw-drawer-amber` S7a chips, `.human-sla-card`). Over the mockup:
 *  - real data: `POST /counselor/messages`; the reply is the server's validated text (text only, never HTML);
 *  - COPY-U1: `msg.counselor_ai_disclosure` stands at the top of the rail before any question (EU AI Act Art. 50(1)); a human takeover
 *    shows `counselor.human_takeover_active_banner`;
 *  - H-6: the conversation is the server's history (`GET /counselor/messages`), polled while a person of the team is answering; each
 *    message says who wrote it (AI answer / the team) and an answer's sources are listed as text (no link: the route serves no URL);
 *  - the feedback row is drawn only when the server offered a signed prompt with the answer (`_feedback_prompt`), and sends codes only;
 *  - TELEGRAM-ONLY: the mockup's "Message Baku Team on WhatsApp" card is the Telegram link sheet (STUDIO desc + button);
 *  - STUDIO states: thinking, a refused or failed question with Retry (same Idempotency-Key), the 1,000-character limit.
 */
export function CounselorPanel() {
  const mock = m.value;
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const turns = thread.value;
  const past = history.value;
  const busy = sending.value;
  const polling = takeoverActive();
  const [draft, setDraft] = useState('');
  const [telegram, setTelegram] = useState<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const tooLong = [...draft.trim()].length > MAX_QUESTION_CHARS;

  // H-6: the conversation is the server's (it survives a reload) and is re-read while a person of the team is answering
  useEffect(() => {
    void refreshHistory();
  }, []);
  useEffect(() => {
    if (!polling) return undefined;
    const timer = setInterval(() => void refreshHistory(), TAKEOVER_POLL_MS);
    return () => clearInterval(timer);
  }, [polling]);
  useEffect(() => {
    if (body.current !== null) body.current.scrollTop = body.current.scrollHeight;
  }, [turns.length, past.length, busy]);

  const submit = (event: Event): void => {
    event.preventDefault();
    if (busy || tooLong || draft.trim() === '') return;
    const text = draft;
    setDraft('');
    void ask(text);
  };

  return (
    <>
      <div class="counselor-body" id="counselorBody" ref={body}>
        <p class="counselor-disclosure" id="counselorDisclosure">
          {regulated('msg.counselor_ai_disclosure')}
        </p>
        {turns.length === 0 && past.length === 0 && (
          <div class="counselor-empty" id="counselorEmpty">
            <h2 class="counselor-empty-title">{mock['counselor.emptyTitle']}</h2>
            {/* M-35: the mockup's "every answer cites official rules" is replaced by what is true of what is drawn (STUDIO, pending) */}
            <p class="counselor-empty-sub" data-copy-pending="mb5-state">
              {copy.counselor.emptySub}
            </p>
            <div class="counselor-prompts" id="counselorPrompts">
              {PROMPTS.map((key) => (
                <button
                  key={key}
                  type="button"
                  class="counselor-prompt-chip"
                  disabled={busy}
                  onClick={() => void ask(mock[key])}
                >
                  {mock[key]}
                </button>
              ))}
            </div>
          </div>
        )}
        <div
          class="counselor-thread"
          id="counselorThread"
          role="log"
          aria-live="polite"
          hidden={turns.length === 0 && past.length === 0}
        >
          {/* M-37: one list in the server's order (a polled staff reply lands after the question it answers) */}
          {conversation(past, turns).map((entry) =>
            entry.kind === 'history' ? (
              <HistoryView key={entry.key} message={entry.message} />
            ) : (
              <TurnView key={entry.key} turn={entry.turn} onTelegram={setTelegram} />
            ),
          )}
          {busy && (
            <p class="counselor-state" role="status" data-copy-pending="mb5-state">
              {copy.counselor.sending}
            </p>
          )}
        </div>
      </div>

      <form class="counselor-composer" id="counselorForm" onSubmit={submit}>
        <label class="sr-only" for="counselorInput">
          {mock['counselor.inputLabel']}
        </label>
        <input
          type="text"
          class="counselor-input"
          id="counselorInput"
          placeholder={mock['counselor.placeholder']}
          autoComplete="off"
          value={draft}
          aria-invalid={tooLong ? true : undefined}
          aria-describedby={tooLong ? 'counselorTooLong' : undefined}
          onInput={(e) => setDraft(e.currentTarget.value)}
        />
        <button
          type="submit"
          class="counselor-send-btn"
          id="counselorSendBtn"
          aria-label={t.value.shell.aria.send}
          aria-busy={busy ? true : undefined}
          disabled={busy || tooLong || draft.trim() === ''}
        >
          <SendIcon />
        </button>
      </form>
      {tooLong && (
        <p class="counselor-composer-note" id="counselorTooLong" role="alert" data-copy-pending="mb5-state">
          {copy.counselor.tooLong}
        </p>
      )}
      {telegram !== null && <TelegramLinkModal onClose={() => setTelegram(null)} returnFocus={telegram} />}
    </>
  );
}

function TurnView(props: { readonly turn: Turn; readonly onTelegram: (opener: HTMLElement) => void }) {
  const mock = m.value;
  const copy = STUDIO_COPY[locale.value];
  const turn = props.turn;
  if (turn.role === 'student')
    return (
      <div class="chat-msg chat-msg-student">
        <div class="chat-bubble-student">{turn.text}</div>
      </div>
    );
  if (turn.role === 'error') {
    const text = isTooLong(turn.failure) ? null : failureText(failureView(turn.failure));
    return (
      <div class="chat-msg chat-msg-ai">
        <div class="forgiving-helper" role="alert" data-copy-pending="mb5-state">
          {text === null ? copy.counselor.tooLong : `${text.title}. ${text.body}`}{' '}
          {!isTooLong(turn.failure) && (
            <button
              type="button"
              class="text-action-btn"
              disabled={sending.value}
              onClick={() => void ask(turn.question, { id: turn.id, key: turn.key })}
            >
              {copy.retry}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div class="chat-msg chat-msg-ai">
      {turn.takeover && (
        <div class="forgiving-helper" role="status">
          <strong>{regulated('counselor.human_takeover_active_banner')}</strong>{' '}
          <span data-copy-pending="mb5-state">{copy.counselor.takeover}</span>
        </div>
      )}
      {!turn.takeover && turn.text !== null && (
        <div class="chat-bubble-ai">
          {turn.ai ? <AiTag /> : null}
          <div>{turn.text}</div>
        </div>
      )}
      {turn.prompt !== null && (
        <div class="chat-fb-row">
          {turn.feedback === 'saved' ? (
            <span class="fw-inline-saved" role="status">
              ✓ {mock['counselor.fbSaved']}
            </span>
          ) : (
            <>
              <button
                type="button"
                class="fw-ico-btn"
                aria-label={copy.counselor.helpful}
                data-copy-pending="mb5-state"
                disabled={turn.feedback === 'sending'}
                onClick={() => void sendFeedback(turn.id, 'UP')}
              >
                <ThumbUp />
              </button>
              <button
                type="button"
                class={`fw-ico-btn${turn.feedback === 'layer2' ? ' is-selected' : ''}`}
                aria-label={copy.counselor.report}
                aria-expanded={turn.feedback === 'layer2'}
                data-copy-pending="mb5-state"
                disabled={turn.feedback === 'sending'}
                onClick={() => setFeedback(turn.id, turn.feedback === 'layer2' ? 'idle' : 'layer2')}
              >
                <ThumbDown />
              </button>
            </>
          )}
        </div>
      )}
      {turn.prompt !== null &&
        (turn.feedback === 'layer2' || (turn.feedback === 'sending' && turn.chips.length > 0)) && (
          <div class="fw-drawer-amber">
            <div class="fw-chips">
              {CHIPS.map(([code, key]) => (
                <button
                  key={code}
                  type="button"
                  class={`fw-chip${turn.chips.includes(code) ? ' is-selected' : ''}`}
                  aria-pressed={turn.chips.includes(code)}
                  data-code={code}
                  onClick={() => toggleChip(turn.id, code)}
                >
                  {mock[key]}
                </button>
              ))}
            </div>
            {turn.human && (
              <div class="human-sla-card">
                <strong>{mock['counselor.humanSlaTitle']}</strong>
                {/* ADR-S-T8-04: the Telegram hand-over exists only while Telegram is on; the SLA title stays (web counselor) */}
                {runtimeConfig().telegramBot !== null && (
                  <>
                    <p data-copy-pending="telegram-only">{copy.counselor.humanDesc}</p>
                    <button
                      type="button"
                      class="btn-charcoal-xs"
                      data-copy-pending="telegram-only"
                      aria-haspopup="dialog"
                      onClick={(event) => props.onTelegram(event.currentTarget)}
                    >
                      {copy.counselor.humanBtn}
                    </button>
                  </>
                )}
              </div>
            )}
            <button
              type="button"
              class="btn-charcoal-xs"
              disabled={turn.feedback === 'sending'}
              onClick={() => void sendFeedback(turn.id, 'DOWN')}
            >
              {mock['fw.submit']}
            </button>
          </div>
        )}
    </div>
  );
}

/** H-6: who wrote a message, said in place: a model answer is tagged as AI; a person of the team is tagged as a person. */
function AiTag() {
  const copy = STUDIO_COPY[locale.value];
  return (
    <span class="chat-role-tag" data-role="AI" data-copy-pending="mb5-state">
      {copy.counselor.aiTag}
    </span>
  );
}

/** One message of the server's conversation (docs/05): roles drawn distinctly, every text and source as text. */
function HistoryView(props: { readonly message: HistoryMessage }) {
  const copy = STUDIO_COPY[locale.value];
  const msg = props.message;
  if (msg.role === 'STUDENT')
    return (
      <div class="chat-msg chat-msg-student" data-message={msg.id}>
        <div class="chat-bubble-student">{msg.text}</div>
      </div>
    );
  if (msg.role === 'SYSTEM')
    return (
      <div class="chat-msg chat-msg-ai" data-message={msg.id}>
        <p class="counselor-state" role="note" data-role="SYSTEM">
          {msg.text}
        </p>
      </div>
    );
  return (
    <div class="chat-msg chat-msg-ai" data-message={msg.id}>
      <div class={msg.role === 'STAFF' ? 'chat-bubble-ai chat-bubble-staff' : 'chat-bubble-ai'}>
        {msg.role === 'STAFF' ? (
          <span class="chat-role-tag" data-role="STAFF" data-copy-pending="mb5-state">
            {copy.counselor.staffTag}
          </span>
        ) : msg.is_ai_generated ? (
          <AiTag />
        ) : null}
        <div>{msg.text}</div>
        {msg.sources.length > 0 && (
          <div class="chat-sources" data-testid="chat-sources">
            <span class="chat-sources-title" data-copy-pending="mb5-state">
              {copy.counselor.sources}
            </span>
            <ul>
              {msg.sources.map((source) => (
                <li key={`${source.node_id}@${String(source.version)}`}>
                  {source.kind} · {source.node_id} · v{String(source.version)}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
