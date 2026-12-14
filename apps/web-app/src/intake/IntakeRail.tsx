import type { SlotKey } from '@prometheus/contracts';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { MOCKUP_CALL } from '../mockup/call-copy';
import { INTAKE_COPY } from './copy';
import {
  EDITORS,
  STAGE_IDS,
  STAGE_SLOTS,
  editText,
  parseEdit,
  stageCaptured,
  stageEntries,
  stageTitle,
  type Identity,
  type SlotMap,
  type StageId,
} from './slots';

/**
 * PORT of the mockup's 01 -> 07 question list (vault mockup/call.js `renderProgressLists` / `buildChecklistInto` / `buildInlinePopover`):
 * the borderless floating list (> 1120 px) and the compact pill + on-demand sheet (<= 1120 px), the same rows, glyphs, whisper values,
 * popover chips and inline edit (Enter saves, Escape cancels, blur commits). Real data: a stage is captured when the server holds any of
 * its slots (01 and 07 come from the account); an inline edit is a typed `PATCH /slots` (a select for catalog values, never free text for
 * them); 01, 07 and exams are shown, not edited here. Allowed changes: Escape on the open sheet returns focus to the pill (a11y).
 */

export interface RailProps {
  readonly locale: UiLocale;
  readonly slots: SlotMap;
  readonly edited: ReadonlySet<SlotKey>;
  readonly identity: Identity | null;
  readonly active: StageId;
  /** an edit can be sent (a session exists) */
  readonly editable: boolean;
  readonly onPatch: (key: SlotKey, value: unknown) => Promise<boolean>;
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function capturedCount(slots: SlotMap, identity: Identity | null): number {
  return STAGE_IDS.filter((stage) =>
    stage === 1 || stage === 7 ? identity !== null : stageCaptured(stage, slots),
  ).length;
}

const stageEdited = (stage: StageId, edited: ReadonlySet<SlotKey>): boolean =>
  stage !== 1 && stage !== 7 && STAGE_SLOTS[stage].some((key) => edited.has(key));

function InlineEditor(props: {
  readonly locale: UiLocale;
  readonly slot: SlotKey;
  readonly value: unknown;
  readonly label: string;
  readonly done: (value: unknown) => void;
}) {
  const editor = EDITORS[props.slot];
  const ref = useRef<HTMLInputElement & HTMLSelectElement>(null);
  const [text, setText] = useState(editText(props.value));
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const settled = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    if (ref.current instanceof HTMLInputElement) ref.current.select();
  }, []);
  const commit = (): void => {
    if (settled.current) return;
    if (text === editText(props.value)) {
      settled.current = true;
      props.done(undefined);
      return;
    }
    const parsed = parseEdit(props.slot, text);
    if (parsed === null) {
      setInvalid(true);
      return;
    }
    settled.current = true;
    props.done(parsed);
  };
  const keys = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      settled.current = true;
      props.done(undefined);
    }
  };
  // R4b N-L: the invalid state is announced and described, not only a title
  const common = {
    class: 'slot-inline-input',
    'aria-label': props.label,
    'aria-invalid': invalid ? true : undefined,
    'aria-describedby': invalid ? errorId : undefined,
    title: invalid ? INTAKE_COPY[props.locale].invalid : undefined,
    onKeyDown: keys,
    onBlur: commit,
  };
  const error = (
    <span id={errorId} class="sr-only" role="alert">
      {invalid ? INTAKE_COPY[props.locale].invalid : ''}
    </span>
  );
  return editor.kind === 'select' ? (
    <>
      <select ref={ref} {...common} value={text} onChange={(e) => setText(e.currentTarget.value)}>
        {editor.options.map((option) => (
          <option key={option} value={option}>
            {INTAKE_COPY[props.locale].values[option] ?? option}
          </option>
        ))}
      </select>
      {error}
    </>
  ) : (
    <>
      <input
        ref={ref}
        {...common}
        type="text"
        inputMode={editor.kind === 'number' ? 'decimal' : undefined}
        value={text}
        onInput={(e) => {
          setText(e.currentTarget.value);
          setInvalid(false);
        }}
      />
      {error}
    </>
  );
}

function Checklist(props: RailProps & { readonly idPrefix: string }) {
  const copy = MOCKUP_CALL[props.locale];
  const [expanded, setExpanded] = useState<StageId | null>(null);
  const [editing, setEditing] = useState<SlotKey | null>(null);

  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && editing === null) setExpanded(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [editing]);

  return (
    <ol class="checklist-list">
      {STAGE_IDS.map((stage) => {
        const captured =
          stage === 1 || stage === 7 ? props.identity !== null : stageCaptured(stage, props.slots);
        const isActive = !captured && props.active === stage;
        const entries = stageEntries(props.locale, stage, props.slots, props.identity);
        const isEdited = stageEdited(stage, props.edited);
        const popoverId = `${props.idPrefix}Popover${String(stage)}`;
        return (
          <li
            key={stage}
            class={`checklist-item ${captured ? 'is-captured' : isActive ? 'is-active' : 'is-upcoming'}`}
          >
            <button
              type="button"
              class="checklist-row-btn"
              disabled={!captured}
              aria-expanded={captured ? expanded === stage : undefined}
              aria-controls={captured && expanded === stage ? popoverId : undefined}
              title={captured ? copy['rail.tapToEdit'] : undefined}
              onClick={() => {
                setExpanded(expanded === stage ? null : stage);
                setEditing(null);
              }}
            >
              <span class="check-glyph" aria-hidden="true">
                {captured ? '✓' : ''}
              </span>
              <span class="check-body">
                <span class="check-title-line">
                  <span class="check-num">{pad(stage)}</span>
                  <span class="check-title">{stageTitle(props.locale, stage, 'short')}</span>
                  {isEdited && <span class="edited-micro-dot" title={copy['rail.edited']} />}
                </span>
                {captured && (
                  <span class="check-whisper-val">{entries.map(([, value]) => value).join(' · ')}</span>
                )}
              </span>
            </button>
            {captured && expanded === stage && (
              <div class="check-popover" id={popoverId}>
                <div class="popover-head">
                  <span class="popover-kicker">
                    {pad(stage)} · {stageTitle(props.locale, stage, 'title').toUpperCase()}
                  </span>
                  {isEdited && <span class="edited-badge">{copy['rail.edited']}</span>}
                </div>
                <div class="popover-chips">
                  {entries.map(([label, value, key]) => {
                    const canEdit = key !== null && props.editable && EDITORS[key].kind !== 'readonly';
                    if (key !== null && editing === key)
                      return (
                        <InlineEditor
                          key={key}
                          locale={props.locale}
                          slot={key}
                          value={props.slots[key]}
                          label={label}
                          done={(next) => {
                            setEditing(null);
                            if (next !== undefined) void props.onPatch(key, next);
                          }}
                        />
                      );
                    return (
                      <button
                        key={`${label}-${String(key)}`}
                        type="button"
                        class="slot-chip-btn"
                        disabled={!canEdit}
                        onClick={() => key !== null && setEditing(key)}
                      >
                        <span class="slot-chip-key">{label}</span>
                        <span class="slot-chip-val">{value}</span>
                      </button>
                    );
                  })}
                </div>
                <p class="popover-hint">{copy['rail.editHint']}</p>
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function RailHeader(props: { readonly locale: UiLocale; readonly captured: number }) {
  const pct = Math.round((props.captured / 7) * 100);
  // the fill's width is set through the CSSOM (the mockup's `style.width`), never a style attribute (CSP, ADR-S-T7-05)
  const fill = useRef<HTMLDivElement>(null);
  useEffect(() => {
    fill.current?.style.setProperty('width', `${String(pct)}%`);
  }, [pct]);
  return (
    <div class="rail-header">
      <div class="rail-header-top">
        <span class="rail-kicker">{MOCKUP_CALL[props.locale]['rail.kicker']}</span>
        <span class="rail-counter">
          {pad(props.captured)} / 07 · {pct}%
        </span>
      </div>
      <div
        class="rail-track"
        role="progressbar"
        aria-label={MOCKUP_CALL[props.locale]['rail.kicker']}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div class="rail-track-fill" ref={fill} />
      </div>
    </div>
  );
}

/** The desktop list (`aside.floating-progress`). */
export function FloatingRail(props: RailProps & { readonly label: string }) {
  return (
    <aside class="floating-progress" id="progressRail" aria-label={props.label}>
      <RailHeader locale={props.locale} captured={capturedCount(props.slots, props.identity)} />
      <Checklist {...props} idPrefix="desktop" />
    </aside>
  );
}

/** The <= 1120 px pill and its on-demand sheet (`.mobile-rail-bar`, `.mobile-rail-sheet`, `.mobile-sheet-backdrop`). */
export function MobileRail(props: RailProps & { readonly label: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const copy = MOCKUP_CALL[props.locale];
  const captured = capturedCount(props.slots, props.identity);
  const close = (): void => {
    setOpen(false);
    trigger.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);
  return (
    <>
      <div class="mobile-rail-bar" id="mobileRailBar">
        <button
          ref={trigger}
          type="button"
          class="mobile-rail-trigger"
          id="mobileRailTrigger"
          aria-expanded={open}
          aria-controls="mobileRailSheet"
          onClick={() => setOpen(!open)}
        >
          <span class="mobile-rail-left">
            <span class={`mobile-rail-dot${captured === 7 ? ' is-complete' : ''}`} aria-hidden="true" />
            <span class="mobile-rail-meta">{pad(captured)} / 07</span>
            <span class="mobile-rail-sep" aria-hidden="true">
              ·
            </span>
            <span class="mobile-rail-stage">{stageTitle(props.locale, props.active, 'short')}</span>
          </span>
          <span class="mobile-rail-chevron" aria-hidden="true">
            ▾
          </span>
        </button>
      </div>
      <div class="mobile-sheet-backdrop" hidden={!open} onClick={close} />
      <section class="mobile-rail-sheet" id="mobileRailSheet" aria-label={props.label} hidden={!open}>
        <RailHeader locale={props.locale} captured={captured} />
        <Checklist {...props} idPrefix="mobile" />
        <div class="mobile-sheet-foot">
          <button type="button" class="mobile-sheet-close" onClick={close}>
            {copy['rail.closeSheet']}
          </button>
        </div>
      </section>
    </>
  );
}
