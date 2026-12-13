import type { FeedbackSentiment, FeedbackSubjectType } from '@prometheus/contracts';
import { scrubPath } from '@prometheus/telemetry-core';
import { TextArea, type UiLocale } from '@prometheus/ui-tokens/primitives';
import type { TargetedKeyboardEvent } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { WhisperApi } from './api.js';
import { BANK, NOTE_MAX_CHARS, NOTE_SOFT_CHARS, UI } from './copy.js';
import styles from './whisper.module.css';

/**
 * `<FeedbackWhisper />` (docs/11 §1 "Whisper, don't interrupt"; comm 2026-12-13 U-3).
 *
 *  - It renders ONLY when `POST /api/v1/feedback/eligibility` answers `eligible: true` with a signed prompt; while the answer is pending,
 *    on `eligible: false` and on any failure of that call it renders nothing (an optional question never becomes an error screen).
 *  - `afterError` is sent as `after_error: true` when the surface has just shown a 5xx or a failure screen: the server then suppresses.
 *  - Closing it (the × button or Escape) posts `/feedback/dismiss` with the prompt (the server's 7 d -> 30 d -> season back-off).
 *  - Layer 1 is one tap; a positive tap answers at once. A negative tap opens Layer 2 (reason chips + an optional note on light surfaces);
 *    the answer is posted when the person sends it, with or without details. The server keeps the first answer per subject.
 *  - PII-free by construction: it sends codes, a scrubbed route and the person's own note (scrubbed again server-side, 350 chars), and
 *    never stores anything client-side.
 *  - Zero Ember; in-place swaps keep the band's height (CLS 0); keyboard: Tab order, Enter/Space, Escape collapses Layer 2 then dismisses.
 */
export interface WhisperSubject {
  readonly subject_type: FeedbackSubjectType;
  readonly target_id: string;
  readonly surface_code: string;
}

export interface WhisperText {
  readonly prompt: string;
  readonly positive: string;
  readonly negative: string;
}

export interface WhisperReason {
  /** A docs/11 §2.1 reason code (`[A-Z_]{2,40}`). */
  readonly code: string;
  readonly label: string;
}

export interface FeedbackWhisperProps {
  readonly api: WhisperApi;
  readonly subject: WhisperSubject;
  readonly locale: UiLocale;
  readonly text: WhisperText;
  /** Layer 2 chips, at most four (docs/11 §1: max 4-5, `reason_codes` cardinality <= 4). */
  readonly reasons: readonly WhisperReason[];
  readonly afterError?: boolean;
  readonly tone?: 'light' | 'obsidian';
  /** Keeps the band's 48 px slot while eligibility is pending or refused, for layouts where content below it is visible. */
  readonly reserve?: boolean;
  /** The page route to report; defaults to the current path. Always scrubbed before it leaves (`/p/[REDACTED]`, no query or fragment). */
  readonly route?: string;
}

interface Answer {
  readonly prompt: string;
  readonly sentiment: FeedbackSentiment;
  /** Send the chosen chips and note (Layer 2 "Send"), or the bare answer. */
  readonly detailed: boolean;
}

type Phase =
  | { readonly name: 'checking' }
  | { readonly name: 'hidden' }
  | { readonly name: 'asking'; readonly prompt: string }
  | { readonly name: 'detailing'; readonly prompt: string }
  | ({ readonly name: 'sending' } & Answer)
  | ({ readonly name: 'failed' } & Answer)
  | { readonly name: 'done'; readonly sentiment: FeedbackSentiment };

const MAX_REASONS = 4;

const join = (...names: (string | false | undefined)[]): string =>
  names.filter((n): n is string => typeof n === 'string' && n !== '').join(' ');

export function FeedbackWhisper({
  api,
  subject,
  locale,
  text,
  reasons,
  afterError = false,
  tone = 'light',
  reserve = false,
  route,
}: FeedbackWhisperProps) {
  const [phase, setPhase] = useState<Phase>({ name: 'checking' });
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [note, setNote] = useState('');
  const ackRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLFieldSetElement>(null);
  const negativeRef = useRef<HTMLButtonElement>(null);
  const legendId = useId();
  const ui = UI[locale].student;
  const { subject_type, target_id, surface_code } = subject;

  useEffect(() => {
    const controller = new AbortController();
    setPhase({ name: 'checking' });
    api
      .eligibility(
        { subject_type, target_id, surface_code, ...(afterError ? { after_error: true } : {}) },
        controller.signal,
      )
      .then(
        (answer) => {
          if (controller.signal.aborted) return;
          setPhase(
            answer.eligible && answer.prompt !== null
              ? { name: 'asking', prompt: answer.prompt.token }
              : { name: 'hidden' },
          );
        },
        () => {
          // an optional prompt whose eligibility could not be read is simply not offered (U-3: render solely on eligible)
          if (!controller.signal.aborted) setPhase({ name: 'hidden' });
        },
      );
    return () => controller.abort();
  }, [api, subject_type, target_id, surface_code, afterError]);

  useEffect(() => {
    if (phase.name === 'done') ackRef.current?.focus();
    if (phase.name === 'detailing') trayRef.current?.querySelector('button')?.focus();
  }, [phase.name]);

  const send = (answer: Answer) => {
    setPhase({ name: 'sending', ...answer });
    const comment = note.trim();
    api
      .submit({
        prompt: answer.prompt,
        sentiment: answer.sentiment,
        ...(answer.detailed && chosen.length > 0 ? { reason_codes: [...chosen] } : {}),
        ...(answer.detailed && comment !== '' && tone === 'light' ? { comment } : {}),
        route: scrubPath(route ?? location.pathname),
      })
      .then(
        () => setPhase({ name: 'done', sentiment: answer.sentiment }),
        () => setPhase({ name: 'failed', ...answer }),
      );
  };

  const dismiss = (prompt: string) => {
    setPhase({ name: 'hidden' });
    // closing is the person's decision and is honoured at once; a failed dismiss only means the server's back-off was not recorded
    api.dismiss({ prompt }).catch(() => undefined);
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    if (phase.name === 'asking') {
      event.preventDefault();
      dismiss(phase.prompt);
    } else if (phase.name === 'detailing') {
      event.preventDefault();
      setPhase({ name: 'asking', prompt: phase.prompt });
      negativeRef.current?.focus();
    }
  };

  if (phase.name === 'checking' || phase.name === 'hidden')
    return reserve ? <div class={styles['reserve']} aria-hidden="true" /> : null;

  const sendingDown = phase.name === 'sending' && phase.sentiment === 'DOWN';
  const prompt = phase.name === 'done' ? '' : phase.prompt;

  const toggle = (code: string) =>
    setChosen((current) =>
      current.includes(code)
        ? current.filter((c) => c !== code)
        : current.length < MAX_REASONS
          ? [...current, code]
          : current,
    );

  return (
    <div
      role="region"
      aria-label={text.prompt}
      class={join(styles['bar'], tone === 'obsidian' && styles['obsidian'])}
      onKeyDown={onKeyDown}
    >
      {phase.name === 'done' ? (
        <div ref={ackRef} class={styles['ack']} role="status" tabIndex={-1}>
          {phase.sentiment === 'UP' ? ui.thanks : ui.sent}
        </div>
      ) : phase.name === 'failed' ? (
        <div class={styles['error']} role="alert">
          <span>{ui.failed}</span>
          <button
            type="button"
            class={styles['quiet']}
            onClick={() =>
              send({ prompt: phase.prompt, sentiment: phase.sentiment, detailed: phase.detailed })
            }
          >
            {ui.retry}
          </button>
        </div>
      ) : (
        <>
          <div class={styles['row']}>
            <span class={styles['prompt']}>{text.prompt}</span>
            <span class={styles['buttons']}>
              <button
                type="button"
                class={styles['choice']}
                aria-busy={phase.name === 'sending' && phase.sentiment === 'UP' ? true : undefined}
                disabled={phase.name === 'sending'}
                onClick={() => send({ prompt, sentiment: 'UP', detailed: false })}
              >
                {text.positive}
              </button>
              <button
                ref={negativeRef}
                type="button"
                class={join(styles['choice'], styles['negative'])}
                aria-expanded={phase.name === 'detailing'}
                disabled={phase.name === 'sending'}
                onClick={() => setPhase({ name: 'detailing', prompt })}
              >
                {text.negative}
              </button>
              {phase.name === 'asking' && (
                <button
                  type="button"
                  class={styles['icon']}
                  aria-label={ui.notNow}
                  onClick={() => dismiss(prompt)}
                >
                  <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                    <path
                      d="M5 5l10 10M15 5L5 15"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      vector-effect="non-scaling-stroke"
                    />
                  </svg>
                </button>
              )}
            </span>
          </div>
          {(phase.name === 'detailing' || sendingDown) && (
            <div class={styles['tray']}>
              {reasons.length > 0 && (
                <fieldset ref={trayRef} class={styles['chips']} aria-labelledby={legendId}>
                  <legend id={legendId} class={styles['legend']}>
                    {ui.reasons}
                  </legend>
                  {reasons.slice(0, MAX_REASONS).map((reason) => (
                    <button
                      key={reason.code}
                      type="button"
                      class={styles['chip']}
                      aria-pressed={chosen.includes(reason.code)}
                      onClick={() => toggle(reason.code)}
                    >
                      {reason.label}
                    </button>
                  ))}
                </fieldset>
              )}
              {tone === 'light' && (
                <TextArea
                  label={BANK['common.pii_hint_student'][locale]}
                  value={note}
                  maxLength={NOTE_MAX_CHARS}
                  softLimit={NOTE_SOFT_CHARS}
                  rows={2}
                  onInput={(event) => setNote(event.currentTarget.value)}
                />
              )}
              <div class={styles['footer']}>
                <button
                  type="button"
                  class={styles['quiet']}
                  disabled={phase.name === 'sending'}
                  onClick={() => send({ prompt, sentiment: 'DOWN', detailed: false })}
                >
                  {ui.skip}
                </button>
                <button
                  type="button"
                  class={styles['submit']}
                  aria-busy={phase.name === 'sending' ? true : undefined}
                  disabled={phase.name === 'sending'}
                  onClick={() => send({ prompt, sentiment: 'DOWN', detailed: true })}
                >
                  {ui.send}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
