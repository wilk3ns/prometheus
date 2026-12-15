import { ApiProblemError } from '@prometheus/api-client';
import type { FeedbackSentiment } from '@prometheus/contracts';
import { TextArea, type UiLocale } from '@prometheus/ui-tokens/primitives';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ParentPulseApi } from './api.js';
import { BANK, BANK_CHIPS, NOTE_MAX_CHARS, NOTE_SOFT_CHARS, PARENT_CHIP_CODES, UI } from './copy.js';
import styles from './pulse.module.css';

/**
 * The Parent Post-Checkout Pulse (docs/11 §2.1 S3; ENG-T7 M-0 item 4): rendered by pay. on the ORDER_PAID confirmation ONLY (never before
 * checkout, on a decline or in an e-mail; the surface owns that rule). A three-step textual scale in the parents' `Siz` / `Вы` register,
 * 48 px rows, zero Ember. One answer per order: the server's single-use 15-minute `pm_pfb` cookie makes a replay a 410, shown calmly.
 */
export interface ParentPulseProps {
  readonly api: ParentPulseApi;
  readonly locale: UiLocale;
}

type Scale = 'clear' | 'question' | 'issue';
const SCALE: readonly Scale[] = ['clear', 'question', 'issue'];
const SENTIMENT: Readonly<Record<Scale, FeedbackSentiment>> = {
  clear: 'UP',
  question: 'NEUTRAL',
  issue: 'DOWN',
};

type Phase = 'asking' | 'sending' | 'done' | 'gone';

export function ParentPulse({ api, locale }: ParentPulseProps) {
  const [phase, setPhase] = useState<Phase>('asking');
  const [selected, setSelected] = useState<Scale | null>(null);
  const [chips, setChips] = useState<readonly number[]>([]);
  const [note, setNote] = useState('');
  const [failed, setFailed] = useState(false);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const questionId = useId();
  const legendId = useId();
  const ui = UI[locale].parent;
  const scaleLabels = BANK_CHIPS['parent_pay.scale'][locale];
  const chipLabels = BANK_CHIPS['parent_pay.chips'][locale];

  useEffect(() => {
    if (phase === 'done' || phase === 'gone') outcomeRef.current?.focus();
  }, [phase]);

  const submit = (scale: Scale) => {
    setPhase('sending');
    setFailed(false);
    const detailed = scale !== 'clear';
    const reasonCodes = [...new Set(chips.map((i) => PARENT_CHIP_CODES[i]).filter((c) => c !== undefined))];
    const comment = note.trim();
    api
      .submit({
        sentiment: SENTIMENT[scale],
        ...(detailed && reasonCodes.length > 0 ? { reason_codes: reasonCodes } : {}),
        ...(detailed && comment !== '' ? { comment } : {}),
      })
      .then(
        () => setPhase('done'),
        (error: unknown) => {
          if (error instanceof ApiProblemError && (error.status === 410 || error.code === 'LINK_GONE')) {
            setPhase('gone');
          } else {
            setFailed(true);
            setPhase('asking');
          }
        },
      );
  };

  const choose = (scale: Scale) => {
    setSelected(scale);
    if (scale === 'clear') submit(scale);
  };

  if (phase === 'done' || phase === 'gone')
    return (
      <section class={styles['box']} aria-labelledby={questionId}>
        <p id={questionId} class={styles['question']}>
          {BANK['parent_pay.prompt'][locale]}
        </p>
        <p
          ref={outcomeRef}
          tabIndex={-1}
          role="status"
          class={phase === 'done' ? styles['ack'] : styles['note']}
        >
          {phase === 'gone' ? ui.gone : selected === 'clear' ? ui.thanks : ui.sent}
        </p>
      </section>
    );

  const busy = phase === 'sending';
  return (
    <section class={styles['box']} aria-labelledby={questionId}>
      <p id={questionId} class={styles['question']}>
        {BANK['parent_pay.prompt'][locale]}
      </p>
      <div class={styles['scale']} role="group" aria-labelledby={questionId}>
        {SCALE.map((scale, i) => (
          <button
            key={scale}
            type="button"
            class={styles['option']}
            aria-pressed={selected === scale}
            aria-busy={busy && selected === scale ? true : undefined}
            disabled={busy}
            onClick={() => choose(scale)}
          >
            {scaleLabels[i]}
          </button>
        ))}
      </div>
      {(selected === 'question' || selected === 'issue') && (
        <div class={styles['details']}>
          <fieldset class={styles['chips']} aria-labelledby={legendId}>
            <legend id={legendId} class={styles['legend']}>
              {ui.reasons}
            </legend>
            {chipLabels.map((label, i) => (
              <button
                key={label}
                type="button"
                class={styles['chip']}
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
          </fieldset>
          <TextArea
            label={BANK['common.pii_hint_parent'][locale]}
            value={note}
            maxLength={NOTE_MAX_CHARS}
            softLimit={NOTE_SOFT_CHARS}
            rows={2}
            disabled={busy}
            onInput={(event) => setNote(event.currentTarget.value)}
          />
          <div class={styles['actions']}>
            <button
              type="button"
              class={styles['submit']}
              aria-busy={busy ? true : undefined}
              disabled={busy}
              onClick={() => submit(selected)}
            >
              {ui.send}
            </button>
          </div>
        </div>
      )}
      {failed && (
        <p role="alert" class={styles['error']}>
          {ui.failed}
        </p>
      )}
    </section>
  );
}
