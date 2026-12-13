import { ApiProblemError } from '@prometheus/api-client';
import type { FeedbackSentiment } from '@prometheus/contracts';
import {
  BANK,
  BANK_CHIPS,
  NOTE_MAX_CHARS,
  PARENT_CHIP_CODES,
  UI,
  type ParentPulseApi,
} from '@prometheus/feedback-whisper/pulse-core';
import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { useEffect, useRef, useState } from 'preact/hooks';
import { SUPPORT_EMAIL } from '../config';
import { PAY_TEXT } from '../mockup/pay-founder-copy';

/**
 * The Parent Post-Checkout Pulse (docs/11 §2.1 S3), ported from vault mockup/pay.html + pay.js @ 48798e0 (`.parent-pulse-card`, layer 1
 * options, the emerald saved line, the amber layer 2 with chips, submit and the concierge link; zero Ember). Behaviour as the mockup's:
 * "clear" saves at once, "question"/"issue" open layer 2, submit saves. Wired to the real single answer (`parentPulseApi`: the server's
 * single-use `pm_pfb` cookie; a replay is a calm 410). TEXT: the question, scale and chips are docs/11 §8 verbatim (BANK), the layer-2
 * title, submit and saved lines are the mockup's. PORT additions: the optional note (docs/11 ADR-11.3, 350 characters, PII hint) inside
 * layer 2, the "gone" and "could not send" lines, aria-pressed on the toggles, focus moved to the saved line. The mockup's WhatsApp link
 * has no real number (dropped scope, flagged): it is the support email.
 */
type Scale = 'clear' | 'question' | 'issue';
const SCALE: readonly Scale[] = ['clear', 'question', 'issue'];
const SENTIMENT: Readonly<Record<Scale, FeedbackSentiment>> = {
  clear: 'UP',
  question: 'NEUTRAL',
  issue: 'DOWN',
};
const BUTTON_IDS: Readonly<Record<Scale, string>> = {
  clear: 'pulseClearBtn',
  question: 'pulseQuestionBtn',
  issue: 'pulseIssueBtn',
};

type Phase = 'asking' | 'sending' | 'saved' | 'gone';

export function Pulse({ api, locale }: { readonly api: ParentPulseApi; readonly locale: UiLocale }) {
  const m = PAY_TEXT[locale];
  const ui = UI[locale].parent;
  const [phase, setPhase] = useState<Phase>('asking');
  const [rating, setRating] = useState<Scale | null>(null);
  const [chips, setChips] = useState<readonly number[]>([]);
  const [note, setNote] = useState('');
  const [failed, setFailed] = useState(false);
  const saved = useRef<HTMLDivElement>(null);
  const scale = BANK_CHIPS['parent_pay.scale'][locale];
  const chipLabels = BANK_CHIPS['parent_pay.chips'][locale];

  useEffect(() => {
    if (phase === 'saved' || phase === 'gone') saved.current?.focus();
  }, [phase]);

  const submit = (choice: Scale): void => {
    setPhase('sending');
    setFailed(false);
    const detailed = choice !== 'clear';
    const reasonCodes = [...new Set(chips.map((i) => PARENT_CHIP_CODES[i]).filter((c) => c !== undefined))];
    const comment = note.trim();
    api
      .submit({
        sentiment: SENTIMENT[choice],
        ...(detailed && reasonCodes.length > 0 ? { reason_codes: reasonCodes } : {}),
        ...(detailed && comment !== '' ? { comment } : {}),
      })
      .then(
        () => setPhase('saved'),
        (error: unknown) => {
          if (error instanceof ApiProblemError && (error.status === 410 || error.code === 'LINK_GONE'))
            setPhase('gone');
          else {
            setFailed(true);
            setPhase('asking');
          }
        },
      );
  };

  const busy = phase === 'sending';
  const done = phase === 'saved' || phase === 'gone';
  return (
    <section class="parent-pulse-card" id="parentPulseCard" aria-labelledby="pulseQuestion">
      {!done && (
        <div id="pulseLayer1">
          <h2 class="pulse-question" id="pulseQuestion">
            {BANK['parent_pay.prompt'][locale]}
          </h2>
          <div class="pulse-options" role="group" aria-labelledby="pulseQuestion">
            {SCALE.map((choice, i) => (
              <button
                key={choice}
                type="button"
                class={rating === choice ? 'pulse-btn is-selected' : 'pulse-btn'}
                id={BUTTON_IDS[choice]}
                data-rating={choice}
                aria-pressed={rating === choice}
                aria-busy={busy && rating === choice ? true : undefined}
                disabled={busy}
                onClick={() => {
                  setRating(choice);
                  if (choice === 'clear') submit(choice);
                }}
              >
                {scale[i]}
              </button>
            ))}
          </div>
        </div>
      )}

      {done && (
        <>
          {/* the question stays the card's name for assistive tech once the options are gone */}
          <h2 class="visually-hidden" id="pulseQuestion">
            {BANK['parent_pay.prompt'][locale]}
          </h2>
          <div
            ref={saved}
            tabIndex={-1}
            class={phase === 'saved' ? 'pulse-saved-emerald' : 'pulse-saved-emerald pulse-gone'}
            id="pulseSaved"
            role="status"
          >
            {phase === 'gone' ? ui.gone : rating === 'clear' ? m.pulseSavedClear : m.pulseSavedIssue}
          </div>
        </>
      )}

      {!done && (rating === 'question' || rating === 'issue') && (
        <div class="pulse-layer2-amber" id="pulseLayer2">
          <p class="pulse-l2-title" id="pulseL2Title">
            {m.pulseL2Title}
          </p>
          <div class="pulse-chips" id="pulseChips" role="group" aria-labelledby="pulseL2Title">
            {chipLabels.map((label, i) => (
              <button
                key={label}
                type="button"
                class={chips.includes(i) ? 'pulse-chip is-selected' : 'pulse-chip'}
                data-code={PARENT_CHIP_CODES[i]}
                aria-pressed={chips.includes(i)}
                disabled={busy}
                onClick={() =>
                  setChips((current) =>
                    current.includes(i) ? current.filter((c) => c !== i) : [...current, i],
                  )
                }
              >
                {label}
              </button>
            ))}
          </div>
          <div class="field-group pulse-note">
            <label class="field-label" for="pulseNote">
              {BANK['common.pii_hint_parent'][locale]}
            </label>
            <textarea
              class="field-input pulse-note-input"
              id="pulseNote"
              rows={2}
              maxLength={NOTE_MAX_CHARS}
              value={note}
              disabled={busy}
              aria-describedby="pulseNoteCount"
              onInput={(event) => setNote(event.currentTarget.value)}
            />
            <span class="pulse-note-count" id="pulseNoteCount">
              {[...note].length} / {NOTE_MAX_CHARS}
            </span>
          </div>
          <div class="pulse-l2-actions">
            <button
              type="button"
              class="btn-charcoal-48"
              id="pulseSubmitBtn"
              aria-busy={busy ? true : undefined}
              disabled={busy}
              onClick={() => submit(rating)}
            >
              {m.pulseSubmit}
            </button>
            <a href={`mailto:${SUPPORT_EMAIL}`} class="btn-outline-48" id="pulseConciergeLink">
              {SUPPORT_EMAIL}
            </a>
          </div>
        </div>
      )}

      {failed && (
        <p role="alert" class="pulse-failed">
          {ui.failed}
        </p>
      )}
    </section>
  );
}
