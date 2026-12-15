import type { SlotKey } from '@prometheus/contracts';
import { scrubPath } from '@prometheus/telemetry-core';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'preact/hooks';
import { MOCKUP_CALL } from '../mockup/call-copy';
import { NO_ACTIVE } from '../portal/link';
import type { FailureText } from '../regulated';
import { feedbackPrompt, sendFeedback, type MatchRow } from './api';
import { INTAKE_COPY } from './copy';
import type { MatchPreview } from './controller';
import {
  EDITORS,
  STAGE_IDS,
  STAGE_SLOTS,
  editText,
  parseEdit,
  slotLabel,
  stageCaptured,
  stageEntries,
  stageTitle,
  type Identity,
  type SlotMap,
  type StageId,
} from './slots';

/**
 * PORT of the mockup's summary phase (vault mockup/call.html `#phaseSummary`, call.js `renderSummary`, `buildSummaryRowEditor`,
 * `renderMatchReadyPanel`, `renderFeedbackWhisper`): header, the <18 notice, the single-layer ledger 01 -> 07 with inline row editors,
 * the one Ember CTA + "Return to call", the match-ready panel and the docs/11 feedback footer, in the mockup's own markup and classes.
 *
 * Real data instead of the mockup's sample: rows from the server's slots (typed editors, `PATCH /slots`, the server re-validates), the
 * <18 notice text is COPY-U1 `auth.signup.minor_notice`, the match panel shows `/complete`'s count and the first rows of `GET /matches`,
 * the footer posts to the feedback API and is shown only when the server offers a prompt. Not drawn (no truthful text or data exists):
 * the delivery badge (no delivery promise), the Stage 06 triage callout (no server classification), the Step 07 phone adder (Telegram
 * only; no phone route) — hand-back.
 */

export interface SummaryProps {
  readonly locale: UiLocale;
  readonly slots: SlotMap;
  readonly edited: ReadonlySet<SlotKey>;
  readonly identity: Identity | null;
  readonly minor: boolean;
  /** the minor notice, verbatim COPY-U1 */
  readonly minorNotice: string;
  readonly reading: boolean;
  readonly phase: 'review' | 'completing' | 'completed';
  readonly canResume: boolean;
  readonly problem: FailureText | null;
  readonly slotProblem: { readonly key: SlotKey; readonly text: FailureText | null } | null;
  readonly matches: MatchPreview | null;
  readonly sessionId: string | null;
  readonly onPatch: (key: SlotKey, value: unknown) => Promise<boolean>;
  readonly onConfirm: () => void;
  readonly onResume: () => void;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const EDITABLE: readonly StageId[] = [2, 3, 4, 5, 6];

function RowEditor(props: {
  readonly locale: UiLocale;
  readonly stage: 2 | 3 | 4 | 5 | 6;
  readonly slots: SlotMap;
  readonly onPatch: SummaryProps['onPatch'];
  readonly close: () => void;
}) {
  const copy = MOCKUP_CALL[props.locale];
  const intake = INTAKE_COPY[props.locale];
  const keys = STAGE_SLOTS[props.stage].filter((key) => EDITORS[key].kind !== 'readonly');
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(keys.map((key) => [key, editText(props.slots[key])])),
  );
  const [invalid, setInvalid] = useState<ReadonlySet<SlotKey>>(new Set());
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement & HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);

  const save = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const changes: [SlotKey, unknown][] = [];
    const bad = new Set<SlotKey>();
    for (const key of keys) {
      const text = texts[key] ?? '';
      if (text === editText(props.slots[key])) continue;
      const value = parseEdit(key, text);
      if (value === null) bad.add(key);
      else changes.push([key, value]);
    }
    setInvalid(bad);
    if (bad.size > 0) return;
    setBusy(true);
    for (const [key, value] of changes)
      if (!(await props.onPatch(key, value))) {
        setInvalid(new Set([key]));
        setBusy(false);
        return;
      }
    setBusy(false);
    props.close();
  };

  return (
    <form class="ledger-editor" noValidate onSubmit={(e) => void save(e)}>
      <div class="ledger-editor-grid">
        {keys.map((key, i) => {
          const editor = EDITORS[key];
          const id = `ledger-${key}`;
          const common = {
            id,
            ...(i === 0 ? { ref: first } : {}),
            'aria-invalid': invalid.has(key) ? true : undefined,
            'aria-describedby': invalid.has(key) ? `${id}-error` : undefined,
          };
          return (
            <div key={key}>
              <label class="ledger-field-label" for={id}>
                {slotLabel(props.locale, key)}
              </label>
              {editor.kind === 'select' ? (
                <select
                  {...common}
                  class="ledger-field-select"
                  value={texts[key] ?? ''}
                  onChange={(e) => setTexts({ ...texts, [key]: e.currentTarget.value })}
                >
                  {(texts[key] ?? '') === '' && <option value="">—</option>}
                  {editor.options.map((option) => (
                    <option key={option} value={option}>
                      {intake.values[option] ?? option}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  {...common}
                  class="ledger-field-input"
                  type="text"
                  inputMode={editor.kind === 'number' ? 'decimal' : undefined}
                  value={texts[key] ?? ''}
                  onInput={(e) => setTexts({ ...texts, [key]: e.currentTarget.value })}
                />
              )}
              {invalid.has(key) && (
                <span class="ledger-field-label ledger-field-error" id={`${id}-error`}>
                  {intake.invalid}
                </span>
              )}
            </div>
          );
        })}
      </div>
      <div class="ledger-editor-actions">
        <button type="submit" class="btn-charcoal-sm" aria-busy={busy ? true : undefined} disabled={busy}>
          {copy['summary.done']}
        </button>
        <button type="button" class="btn-ghost-sm" disabled={busy} onClick={props.close}>
          {copy['summary.cancel']}
        </button>
      </div>
    </form>
  );
}

function Ledger(props: SummaryProps) {
  const copy = MOCKUP_CALL[props.locale];
  const intake = INTAKE_COPY[props.locale];
  const [editing, setEditing] = useState<StageId | null>(null);
  const done = props.phase !== 'review';
  return (
    <div class="surface-card ledger-card" id="summaryLedger" role="group" aria-label={intake.aria.ledger}>
      {STAGE_IDS.map((stage) => {
        const captured =
          stage === 1 || stage === 7 ? props.identity !== null : stageCaptured(stage, props.slots);
        const entries = stageEntries(props.locale, stage, props.slots, props.identity);
        const isEdited = stage !== 1 && stage !== 7 && STAGE_SLOTS[stage].some((k) => props.edited.has(k));
        const canEdit = EDITABLE.includes(stage) && !done;
        const isEditing = editing === stage && canEdit;
        const titleId = `ledgerTitle${String(stage)}`;
        return (
          <div class="ledger-row" key={stage}>
            <div class="ledger-row-main">
              <div class="ledger-row-left">
                <span class="ledger-num">{pad(stage)}</span>
                <div class="ledger-info">
                  <div class="ledger-title-line">
                    <span class="ledger-title" id={titleId}>
                      {stageTitle(props.locale, stage, 'title')}
                    </span>
                    {stage === 1 && props.minor && <span class="minor-inline-badge">&lt;18</span>}
                    {isEdited && <span class="edited-badge">{copy['rail.edited']}</span>}
                  </div>
                  <div class="ledger-summary-line">
                    {captured
                      ? entries.map(([, value]) => value).join('  ·  ')
                      : props.reading
                        ? intake.readingProfile
                        : copy['phone.notAdded']}
                  </div>
                </div>
              </div>
              {canEdit && (
                <button
                  type="button"
                  class="ledger-edit-btn"
                  aria-expanded={isEditing}
                  aria-describedby={titleId}
                  onClick={() => setEditing(isEditing ? null : stage)}
                >
                  {isEditing ? copy['summary.cancel'] : copy['summary.edit']}
                </button>
              )}
            </div>
            {isEditing && stage !== 1 && stage !== 7 && (
              <RowEditor
                locale={props.locale}
                stage={stage}
                slots={props.slots}
                onPatch={props.onPatch}
                close={() => setEditing(null)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

function tierLabel(locale: UiLocale, tier: MatchRow['fit_tier']): string {
  const copy = MOCKUP_CALL[locale];
  if (tier === 'ELIGIBLE_NOW') return copy['summary.matchEligible'];
  if (tier === 'CONDITIONAL') return copy['summary.matchConditional'];
  return INTAKE_COPY[locale].reach;
}

const eur = (n: number): string => `€${new Intl.NumberFormat('en-US').format(n)}`;

function MatchPanel(props: { readonly locale: UiLocale; readonly matches: MatchPreview }) {
  const intake = INTAKE_COPY[props.locale];
  const rows = props.matches.rows.slice(0, 3);
  return (
    <div class="match-ready-panel" id="matchReadyPanel" role="status">
      <div class="match-ready-head">
        <span class="status-chip chip-emerald">{intake.matchChip(props.matches.count)}</span>
      </div>
      <p class="match-ready-copy">{props.matches.count > 0 ? intake.matchCopy : intake.noMatches}</p>
      <div class="match-preview-list">
        {rows.map((row) => (
          <div class="match-preview-row" key={row.match_id}>
            <div>
              <div class="match-uni-name">{row.university_name_en}</div>
              <div class="match-uni-sub">
                {[
                  row.country_iso2,
                  row.program_name_en,
                  row.tuition_annual_eur === null ? null : `${eur(row.tuition_annual_eur)}${intake.perYear}`,
                ]
                  .filter((part) => part !== null)
                  .join(' · ')}
              </div>
            </div>
            <span class="match-uni-pill">{tierLabel(props.locale, row.fit_tier)}</span>
          </div>
        ))}
        <Link to="/" className="btn-charcoal-sm match-portal-link" activeProps={NO_ACTIVE}>
          {intake.portalLink}
        </Link>
      </div>
    </div>
  );
}

type Whisper =
  | { readonly name: 'hidden' }
  | { readonly name: 'idle' | 'layer2'; readonly prompt: string }
  | { readonly name: 'sending' | 'failed'; readonly prompt: string; readonly sentiment: 'UP' | 'DOWN' }
  | { readonly name: 'saved_pos' | 'saved_neg' };

const CHIPS = ['0', '1', '2', '3', '4'] as const;
const MAX_REASONS = 4;

/** The mockup's flush `<FeedbackWhisper />` footer (fw-*), wired to the docs/11 feedback API (zero Ember, ADR-11.1). */
function FeedbackFooter(props: {
  readonly locale: UiLocale;
  readonly sessionId: string;
  readonly editedCount: number;
}) {
  const copy = MOCKUP_CALL[props.locale];
  const intake = INTAKE_COPY[props.locale];
  const [state, setState] = useState<Whisper>({ name: 'hidden' });
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [note, setNote] = useState('');
  const saved = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    feedbackPrompt(props.sessionId, controller.signal).then(
      (prompt) => {
        if (!controller.signal.aborted && prompt !== null) setState({ name: 'idle', prompt });
      },
      // an optional question whose eligibility could not be read is simply not offered (U-3)
      () => undefined,
    );
    return () => controller.abort();
  }, [props.sessionId]);

  useEffect(() => {
    if (state.name === 'saved_pos' || state.name === 'saved_neg') saved.current?.focus();
  }, [state.name]);

  if (state.name === 'hidden') return null;

  const send = (prompt: string, sentiment: 'UP' | 'DOWN'): void => {
    setState({ name: 'sending', prompt, sentiment });
    const comment = note.trim();
    sendFeedback({
      prompt,
      sentiment,
      ...(sentiment === 'DOWN' && chosen.length > 0 ? { reason_codes: [...chosen] } : {}),
      ...(sentiment === 'DOWN' && comment !== '' ? { comment } : {}),
      route: scrubPath(location.pathname),
    }).then(
      () => setState({ name: sentiment === 'UP' ? 'saved_pos' : 'saved_neg' }),
      () => setState({ name: 'failed', prompt, sentiment }),
    );
  };

  const isSaved = state.name === 'saved_pos' || state.name === 'saved_neg';
  const prompt = 'prompt' in state ? state.prompt : '';
  const layer2 =
    state.name === 'layer2' || (state.name !== 'idle' && 'sentiment' in state && state.sentiment === 'DOWN');
  const busy = state.name === 'sending';
  return (
    <footer class="feedback-whisper" id="feedbackWhisper" aria-label={intake.aria.feedback}>
      <div class="fw-layer1" hidden={isSaved}>
        <p class="fw-prompt">{props.editedCount >= 2 ? copy['fw.promptEdited'] : copy['fw.promptDefault']}</p>
        <div class="fw-actions" role="group" aria-label={intake.aria.rating}>
          <button
            type="button"
            class="fw-pill"
            aria-pressed={false}
            disabled={busy}
            onClick={() => send(prompt, 'UP')}
          >
            <svg
              class="fw-ico"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M6.5 9.2V16.5H4a1.2 1.2 0 0 1-1.2-1.2v-4.9A1.2 1.2 0 0 1 4 9.2h2.5Z" />
              <path d="M6.5 9.2 9.4 3.4a1.6 1.6 0 0 1 2.9.9v2.9h3.4a1.6 1.6 0 0 1 1.56 1.96l-1.1 5.2a2 2 0 0 1-1.95 1.58H6.5" />
            </svg>
            <span>{copy['fw.accurate']}</span>
          </button>
          <button
            type="button"
            class={`fw-pill${layer2 ? ' is-selected' : ''}`}
            aria-pressed={layer2}
            aria-expanded={layer2}
            aria-controls="fwLayer2"
            disabled={busy}
            onClick={() =>
              setState(state.name === 'layer2' ? { name: 'idle', prompt } : { name: 'layer2', prompt })
            }
          >
            <svg
              class="fw-ico"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M13.5 10.8V3.5H16a1.2 1.2 0 0 1 1.2 1.2v4.9a1.2 1.2 0 0 1-1.2 1.2h-2.5Z" />
              <path d="M13.5 10.8 10.6 16.6a1.6 1.6 0 0 1-2.9-.9v-2.9H4.3a1.6 1.6 0 0 1-1.56-1.96l1.1-5.2A2 2 0 0 1 5.79 4.06h7.71" />
            </svg>
            <span>{copy['fw.off']}</span>
          </button>
        </div>
      </div>

      <div
        class="fw-saved"
        role="status"
        hidden={!isSaved && state.name !== 'failed'}
        ref={saved}
        tabIndex={-1}
      >
        {state.name === 'failed' ? (
          <span>{intake.feedbackFailed}</span>
        ) : (
          <>
            <span class="fw-saved-check" aria-hidden="true">
              ✓
            </span>
            <span>{state.name === 'saved_neg' ? copy['fw.savedNeg'] : copy['fw.savedPos']}</span>
          </>
        )}
      </div>

      <div class="fw-layer2" id="fwLayer2" hidden={!layer2 || isSaved}>
        <p class="fw-l2-label" id="fwL2Label">
          {copy['fw.selectReason']}
        </p>
        <div class="fw-chips" role="group" aria-labelledby="fwL2Label">
          {CHIPS.map((i) => {
            const code = copy[`fw.chips.${i}.code`];
            const on = chosen.includes(code);
            return (
              <button
                key={code}
                type="button"
                class={`fw-chip${on ? ' is-selected' : ''}`}
                aria-pressed={on}
                disabled={busy || (!on && chosen.length >= MAX_REASONS)}
                onClick={() => setChosen(on ? chosen.filter((c) => c !== code) : [...chosen, code])}
              >
                {copy[`fw.chips.${i}.label`]}
              </button>
            );
          })}
        </div>
        <div class="fw-note-wrap">
          <label class="sr-only" for="fwTextarea">
            {copy['fw.noteLabel']}
          </label>
          <textarea
            class="fw-textarea"
            id="fwTextarea"
            rows={2}
            maxLength={350}
            placeholder={copy['fw.notePlaceholder']}
            value={note}
            disabled={busy}
            onInput={(e) => setNote(e.currentTarget.value)}
          />
          <span class="fw-char-counter" hidden={note.length < 280}>
            {note.length}/350
          </span>
        </div>
        <div class="fw-l2-actions">
          <button
            type="button"
            class="fw-submit-btn"
            aria-busy={busy ? true : undefined}
            disabled={busy}
            onClick={() => send(prompt, 'DOWN')}
          >
            {copy['fw.submit']}
          </button>
          <button
            type="button"
            class="fw-cancel-btn"
            disabled={busy}
            onClick={() => setState({ name: 'idle', prompt })}
          >
            {copy['fw.cancel']}
          </button>
        </div>
      </div>
    </footer>
  );
}

export function IntakeSummary(props: SummaryProps) {
  const copy = MOCKUP_CALL[props.locale];
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const completed = props.phase === 'completed';
  return (
    <section class="phase-panel phase-summary" id="phaseSummary" aria-labelledby="summaryTitle">
      <div class="summary-container">
        <div class="summary-header">
          <h1 class="summary-title" id="summaryTitle" ref={title} tabIndex={-1}>
            {copy['summary.title']}
          </h1>
          <p class="summary-sub">{copy['summary.sub']}</p>
        </div>

        {props.minor && (
          <div class="summary-notice-amber" id="summaryMinorNotice" role="status">
            <span class="notice-badge">{copy['summary.minorBadge']}</span>
            <p class="notice-text">{props.minorNotice}</p>
          </div>
        )}

        {props.problem !== null && (
          <div class="summary-notice-amber" role="alert">
            <span class="notice-badge">{props.problem.title}</span>
            <p class="notice-text">{props.problem.body}</p>
          </div>
        )}
        {props.slotProblem?.text != null && (
          <div class="summary-notice-amber" role="alert">
            <span class="notice-badge">{slotLabel(props.locale, props.slotProblem.key)}</span>
            <p class="notice-text">{props.slotProblem.text.body}</p>
          </div>
        )}

        <Ledger {...props} />

        <div class="summary-cta-row">
          <button
            type="button"
            class="btn-ember-primary"
            id="confirmProfileBtn"
            data-cta="primary"
            aria-busy={props.phase === 'completing' ? true : undefined}
            aria-disabled={props.phase !== 'review' ? true : undefined}
            onClick={() => props.phase === 'review' && props.onConfirm()}
          >
            <span>{completed ? copy['summary.confirmedCta'] : copy['summary.confirmCta']}</span>
            <span aria-hidden="true">→</span>
          </button>
          {props.canResume && !completed && (
            <button type="button" class="btn-ghost-action" onClick={props.onResume}>
              {copy['summary.resumeBtn']}
            </button>
          )}
        </div>

        {completed && props.matches !== null && <MatchPanel locale={props.locale} matches={props.matches} />}

        {props.sessionId !== null && (
          <FeedbackFooter locale={props.locale} sessionId={props.sessionId} editedCount={props.edited.size} />
        )}
      </div>
    </section>
  );
}
