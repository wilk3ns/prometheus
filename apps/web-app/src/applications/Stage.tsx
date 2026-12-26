import { failureView } from '@prometheus/api-client';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ConsentRow } from '../checkout/ConsentRow';
import { onForget } from '../forget';
import { vaultUploadOrigin } from '../config';
import { safeHttpsHref, storageHref } from '../links';
import { applicationsKey } from '../data';
import { locale } from '../locale';
import { longDate } from '../matches/format';
import { STUDIO_COPY } from '../portal/studio-copy';
import { failureText, regulated } from '../regulated';
import { session } from '../session/app-session';
import type { Application } from './api';
import { requirementName } from './copy';
import {
  createHandoverArchive,
  declineCorrection,
  listCorrections,
  markSubmitted,
  submitConfirmationFor,
  openCorrection,
  reportDecision,
  setPortalReminders,
  submissionPack,
  type CorrectionFlagCode,
  type DecisionOutcome,
  type HandoverArchive,
  type SubmissionPack,
} from './stage-api';
import '../portal/mb5.css';

/**
 * Stages 5-8 of one application card, STUDIO-designed in the mockup's card language (vault mockup/dashboard.* draws none of them): the
 * Stage 6 submission pack (explicit lock warning -> 5-minute download links + the official portal -> the COPY-U1
 * `stage6.pack.confirm_submitted_checkbox`, never pre-ticked -> Mark as submitted), the portal check-in reminders with the COPY-U1 mute
 * prompt (`msg.portal_check_mute_btn`, `msg.portal_mute.*`), the reported outcome, and the post-submission correction path (FO-T6-2).
 * Counselor-guided: the student submits on the university's own site; nothing here submits anything for them.
 * Every state is the server's: the view re-reads `GET /applications` after each write. Download links are opened by the student's click
 * only and never stored.
 */

const owner = (): string => session.account.value?.applicantId ?? 'anonymous';
const FLAGS: readonly CorrectionFlagCode[] = [
  'ILLEGIBLE',
  'EXPIRED',
  'WRONG_DOCUMENT',
  'TRANSLATION_REQUIRED',
  'CERTIFICATION_REQUIRED',
  'OTHER',
];
const OUTCOMES: readonly DecisionOutcome[] = ['ACCEPTED', 'REJECTED', 'WAITLISTED', 'WITHDRAWN'];

/** One Idempotency-Key per application and act for this tab: a double tap or a retry never records a second statement. */
const keys = new Map<string, string>();
onForget(() => keys.clear());
const keyFor = (id: string): string => {
  let key = keys.get(`${owner()}:${id}`);
  if (key === undefined) {
    key = crypto.randomUUID();
    keys.set(`${owner()}:${id}`, key);
  }
  return key;
};

function problemLine(error: unknown, fallback: string): string {
  const text = failureText(failureView(error));
  return text === null ? fallback : `${text.title}. ${text.body}`;
}

export function StageSection(props: {
  readonly app: Application;
  readonly onSwap: (() => void) | undefined;
}) {
  const { app } = props;
  if (app.status === 'COLLECTING_DOCS') return <Collecting onSwap={props.onSwap} />;
  if (app.status === 'READY_TO_SUBMIT') return <Ready app={app} onSwap={props.onSwap} />;
  if (app.status === 'SUBMITTED' || app.status === 'DECISION_RECEIVED' || app.status === 'HANDED_OVER')
    return <Submitted app={app} />;
  return null;
}

function SwapButton(props: { readonly onSwap: (() => void) | undefined }) {
  const copy = STUDIO_COPY[locale.value];
  if (props.onSwap === undefined) return null;
  return (
    <button
      type="button"
      class="btn-outline-sm"
      data-swap=""
      data-copy-pending="mb5-state"
      aria-haspopup="dialog"
      onClick={props.onSwap}
    >
      {copy.swap.button}
    </button>
  );
}

function Collecting(props: { readonly onSwap: (() => void) | undefined }) {
  const copy = STUDIO_COPY[locale.value];
  return (
    <div class="stage-block" data-stage="collecting" data-copy-pending="mb5-state">
      <strong>{copy.stage.packTitle}</strong>
      <p>{copy.stage.collectingBody}</p>
      <div class="stage-actions">
        <SwapButton onSwap={props.onSwap} />
      </div>
    </div>
  );
}

function Ready(props: { readonly app: Application; readonly onSwap: (() => void) | undefined }) {
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const queryClient = useQueryClient();
  const { app } = props;
  const [pack, setPack] = useState<SubmissionPack | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmedIn, setConfirmedIn] = useState<UiLocale | null>(null);
  const [reference, setReference] = useState('');
  const [marking, setMarking] = useState(false);
  const [helper, setHelper] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const locked = app.swap_locked_at !== null || pack !== null;
  const portal = safeHttpsHref(app.portal_url);
  const confirmed = confirmedIn === shown;
  const baseId = `stage-${app.id}`;

  useEffect(() => {
    if (pack === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pack]);

  const open = (): void => {
    if (opening) return;
    setOpening(true);
    setError(null);
    submissionPack(app.id)
      .then(
        (answer) => {
          setPack(answer);
          setNow(Date.now());
          // the lock is the server's: the card re-reads it (the swap button goes away)
          void queryClient.invalidateQueries({ queryKey: applicationsKey() });
        },
        (failure: unknown) => setError(problemLine(failure, copy.failed)),
      )
      .finally(() => setOpening(false));
  };

  const mark = (): void => {
    if (marking) return;
    if (!confirmed) {
      setHelper(copy.stage.confirmFirst);
      document.getElementById(`${baseId}-confirm-box`)?.focus();
      return;
    }
    setHelper(null);
    setMarking(true);
    setError(null);
    const ref = reference.trim();
    // the statement ticked in the language shown travels with the request (ENG-T7 M-Q 6b): the server records exactly that text
    const confirmation = submitConfirmationFor(shown);
    markSubmitted(
      app.id,
      ref === '' ? { confirmation } : { confirmation, external_application_ref: ref },
      keyFor(`${app.id}:submitted`),
    ).then(
      () => void queryClient.invalidateQueries({ queryKey: applicationsKey() }),
      (failure: unknown) => {
        setError(problemLine(failure, copy.failed));
        setMarking(false);
        // N-AG: a lost 2xx may have recorded the submission: re-read, so the server's SUBMITTED shows instead of a later key conflict
        void queryClient.invalidateQueries({ queryKey: applicationsKey() });
      },
    );
  };

  return (
    <div class="stage-block" data-stage="ready">
      <strong data-copy-pending="mb5-state">{copy.stage.packTitle}</strong>
      <p data-copy-pending="mb5-state">{copy.stage.readyBody}</p>
      {!locked && (
        <p class="app-check-detail is-amber" role="note" data-copy-pending="mb5-state" id={`${baseId}-lock`}>
          {copy.stage.lockWarning}
        </p>
      )}
      <div class="stage-actions">
        <button
          type="button"
          class="btn-charcoal-sm"
          id={`${baseId}-pack`}
          data-copy-pending="mb5-state"
          aria-describedby={locked ? undefined : `${baseId}-lock`}
          aria-busy={opening ? true : undefined}
          disabled={opening}
          onClick={open}
        >
          {opening ? copy.stage.opening : locked ? copy.stage.freshLinks : copy.stage.openPack}
        </button>
        {!locked && <SwapButton onSwap={props.onSwap} />}
      </div>

      {pack !== null && (
        <>
          <ul class="stage-pack-list" aria-label={copy.stage.packTitle}>
            {pack.manifest.map((entry) => {
              const href = storageHref(entry.download_url, vaultUploadOrigin());
              const live =
                href !== null &&
                entry.download_expires_at !== null &&
                Date.parse(entry.download_expires_at) > now;
              return (
                <li key={entry.document_id}>
                  <span class="stage-pack-name">
                    {requirementName(shown, entry.requirement_code)}
                    <br />
                    {entry.filename}
                  </span>
                  {live ? (
                    <a
                      href={href}
                      class="btn-outline-sm"
                      target="_blank"
                      rel="noopener noreferrer"
                      data-copy-pending="mb5-state"
                    >
                      {copy.stage.download}
                    </a>
                  ) : (
                    <span class="mono-tag-stone" data-copy-pending="mb5-state">
                      {copy.stage.noLink}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          <p class="app-check-detail" data-copy-pending="mb5-state">
            {copy.stage.packLinksNote}
          </p>
        </>
      )}

      {locked && (
        <>
          <div class="stage-actions">
            {portal !== null ? (
              <a
                href={portal}
                class="btn-outline-sm"
                id={`${baseId}-portal`}
                target="_blank"
                rel="noopener noreferrer"
                data-copy-pending="mb5-state"
              >
                {copy.stage.portalLink} ↗
              </a>
            ) : (
              <span data-copy-pending="mb5-state">{copy.stage.portalMissing}</span>
            )}
          </div>
          <p data-copy-pending="mb5-state">{copy.stage.guided}</p>
          <div class="stage-field">
            <label class="field-label" for={`${baseId}-ref`} data-copy-pending="mb5-state">
              {copy.stage.refLabel}
            </label>
            <input
              type="text"
              class="field-input mono-input"
              id={`${baseId}-ref`}
              maxLength={128}
              autoComplete="off"
              value={reference}
              aria-describedby={`${baseId}-ref-hint`}
              onInput={(e) => setReference(e.currentTarget.value)}
            />
            <span class="profile-field-hint" id={`${baseId}-ref-hint`} data-copy-pending="mb5-state">
              {copy.stage.refHint}
            </span>
          </div>
          <ConsentRow
            key={`${shown}:${app.id}`}
            rowId={`${baseId}-confirm`}
            id={`${baseId}-confirm-box`}
            variant="tinted"
            onChange={(checked) => {
              setConfirmedIn(checked ? shown : null);
              if (checked) setHelper(null);
            }}
          >
            {regulated('stage6.pack.confirm_submitted_checkbox')}
          </ConsentRow>
          <div class="forgiving-helper" role="status" hidden={helper === null} data-copy-pending="mb5-state">
            {helper}
          </div>
          <div class="stage-actions">
            <button
              type="button"
              class="btn-charcoal-sm"
              id={`${baseId}-submitted`}
              data-copy-pending="mb5-state"
              aria-busy={marking ? true : undefined}
              aria-disabled={!confirmed || marking ? true : undefined}
              onClick={mark}
            >
              {marking ? copy.stage.marking : copy.stage.markSubmitted}
            </button>
          </div>
        </>
      )}
      {error !== null && (
        <div class="forgiving-helper" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

function Submitted(props: { readonly app: Application }) {
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const queryClient = useQueryClient();
  const { app } = props;
  const baseId = `stage-${app.id}`;
  const [muting, setMuting] = useState(false);
  const [asking, setAsking] = useState<DecisionOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decided = app.decision_outcome;
  const label = (o: string): string => copy.stage.outcome[o as DecisionOutcome] ?? o;

  const write = (act: () => Promise<unknown>): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    act()
      .then(() => {
        setMuting(false);
        setAsking(null);
        return queryClient.invalidateQueries({ queryKey: applicationsKey() });
      })
      .catch((failure: unknown) => setError(problemLine(failure, copy.failed)))
      .finally(() => setBusy(false));
  };
  const decide = (outcome: DecisionOutcome): void =>
    write(() => reportDecision(app.id, outcome, keyFor(`${app.id}:decision:${outcome}`)));

  return (
    <div class="stage-block" data-stage="submitted">
      <strong data-copy-pending="mb5-state">
        {copy.stage.submittedTitle(app.submitted_at === null ? '—' : longDate(shown, app.submitted_at))}
      </strong>

      {decided !== null ? (
        <p>
          <span class="mono-tag-emerald" data-copy-pending="mb5-state" id={`${baseId}-decided`}>
            {copy.stage.decided(label(decided))}
          </span>
        </p>
      ) : (
        <>
          {/* portal check-ins (WF reminders) and the COPY-U1 mute prompt: its answers report the outcome or just mute */}
          {app.portal_reminders_enabled ? (
            <p data-copy-pending="mb5-state">{copy.stage.remindersOn}</p>
          ) : (
            <p role="status">{regulated('msg.portal_mute.confirmed')}</p>
          )}
          {app.portal_reminders_enabled && !muting && (
            <div class="stage-actions">
              <button
                type="button"
                class="btn-outline-sm"
                id={`${baseId}-mute`}
                aria-expanded={false}
                onClick={() => setMuting(true)}
              >
                {regulated('msg.portal_check_mute_btn')}
              </button>
            </div>
          )}
          {app.portal_reminders_enabled && muting && (
            <div class="fw-drawer-amber" role="group" aria-labelledby={`${baseId}-mute-prompt`}>
              <p class="fw-drawer-title" id={`${baseId}-mute-prompt`}>
                {regulated('msg.portal_mute.prompt')}
              </p>
              <div class="fw-chips">
                <button type="button" class="fw-chip" disabled={busy} onClick={() => decide('ACCEPTED')}>
                  {regulated('msg.portal_mute.accepted')}
                </button>
                <button type="button" class="fw-chip" disabled={busy} onClick={() => decide('REJECTED')}>
                  {regulated('msg.portal_mute.rejected')}
                </button>
                <button
                  type="button"
                  class="fw-chip"
                  id={`${baseId}-just-mute`}
                  disabled={busy}
                  onClick={() => write(() => setPortalReminders(app.id, false))}
                >
                  {regulated('msg.portal_mute.just_mute')}
                </button>
              </div>
            </div>
          )}
          {!app.portal_reminders_enabled && (
            <div class="stage-actions">
              <button
                type="button"
                class="text-action-btn"
                data-copy-pending="mb5-state"
                disabled={busy}
                onClick={() => write(() => setPortalReminders(app.id, true))}
              >
                {copy.stage.remindersOnAgain}
              </button>
            </div>
          )}

          <strong data-copy-pending="mb5-state" id={`${baseId}-outcome`}>
            {copy.stage.outcomeTitle}
          </strong>
          <p data-copy-pending="mb5-state">{copy.stage.outcomeNote}</p>
          {asking === null ? (
            <div class="stage-actions" role="group" aria-labelledby={`${baseId}-outcome`}>
              {OUTCOMES.map((o) => (
                <button
                  key={o}
                  type="button"
                  class="btn-outline-sm"
                  data-outcome={o}
                  data-copy-pending="mb5-state"
                  disabled={busy}
                  onClick={() => setAsking(o)}
                >
                  {copy.stage.outcome[o]}
                </button>
              ))}
            </div>
          ) : (
            <div class="forgiving-helper" role="alertdialog" aria-labelledby={`${baseId}-ask`}>
              <span id={`${baseId}-ask`} data-copy-pending="mb5-state">
                {copy.stage.outcomeConfirm(copy.stage.outcome[asking])}
              </span>
              <div class="stage-actions">
                <button
                  type="button"
                  class="btn-charcoal-sm"
                  id={`${baseId}-outcome-yes`}
                  data-copy-pending="mb5-state"
                  aria-busy={busy ? true : undefined}
                  disabled={busy}
                  onClick={() => decide(asking)}
                >
                  {copy.stage.outcomeYes}
                </button>
                <button
                  type="button"
                  class="btn-outline-sm"
                  data-copy-pending="mb5-state"
                  disabled={busy}
                  onClick={() => setAsking(null)}
                >
                  {copy.stage.outcomeNo}
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {error !== null && (
        <div class="forgiving-helper" role="alert">
          {error}
        </div>
      )}
      {app.status === 'SUBMITTED' && <Corrections app={app} />}
    </div>
  );
}

/** FO-T6-2: open (or decline) a correction for a submitted SUBMISSION-phase document; the upload itself is the line's own row above. */
function Corrections(props: { readonly app: Application }) {
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const queryClient = useQueryClient();
  const { app } = props;
  const baseId = `corr-${app.id}`;
  const [item, setItem] = useState('');
  const [flag, setFlag] = useState<CorrectionFlagCode | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useQuery({
    queryKey: [owner(), 'corrections', app.id],
    queryFn: ({ signal }) => listCorrections(app.id, signal),
    retry: false,
  });
  const lines = app.checklist.filter((l) => l.document !== null);
  const nameOf = (itemId: string): string => {
    const code = app.checklist.find((l) => l.id === itemId)?.requirement_code;
    return code === undefined ? '' : requirementName(shown, code);
  };
  const refresh = (): Promise<unknown> =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: [owner(), 'corrections', app.id] }),
      queryClient.invalidateQueries({ queryKey: applicationsKey() }),
    ]);
  const run = (act: () => Promise<unknown>): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    act()
      .then(refresh)
      .catch((failure: unknown) => setError(problemLine(failure, copy.failed)))
      .finally(() => setBusy(false));
  };
  if (lines.length === 0) return null;

  return (
    <section class="stage-corrections-block" aria-labelledby={`${baseId}-title`}>
      <strong data-copy-pending="mb5-state" id={`${baseId}-title`}>
        {copy.stage.correctionTitle}
      </strong>
      <p data-copy-pending="mb5-state">{copy.stage.correctionBody}</p>
      {(list.data ?? []).length > 0 && (
        <ul class="stage-corrections">
          {(list.data ?? []).map((c) => (
            <li key={c.id} data-copy-pending="mb5-state">
              {c.status === 'OPEN' ? (
                <>
                  {copy.stage.correctionOpen(nameOf(c.checklist_item_id), longDate(shown, c.expires_at))}{' '}
                  <button
                    type="button"
                    class="text-action-btn"
                    disabled={busy}
                    onClick={() => run(() => declineCorrection(app.id, c.checklist_item_id, c.id))}
                  >
                    {copy.stage.correctionDecline}
                  </button>
                </>
              ) : (
                `${nameOf(c.checklist_item_id)}: ${copy.stage.correctionState[c.status] ?? c.status}`
              )}
            </li>
          ))}
        </ul>
      )}
      <div class="stage-select-row">
        <div class="field-group">
          <label class="field-label" for={`${baseId}-item`} data-copy-pending="mb5-state">
            {copy.stage.correctionDocument}
          </label>
          <select
            class="field-input"
            id={`${baseId}-item`}
            value={item}
            onChange={(e) => setItem(e.currentTarget.value)}
          >
            <option value="">{copy.stage.choose}</option>
            {lines.map((l) => (
              <option key={l.id} value={l.id}>
                {requirementName(shown, l.requirement_code)}
              </option>
            ))}
          </select>
        </div>
        <div class="field-group">
          <label class="field-label" for={`${baseId}-flag`} data-copy-pending="mb5-state">
            {copy.stage.correctionReason}
          </label>
          <select
            class="field-input"
            id={`${baseId}-flag`}
            value={flag}
            onChange={(e) => setFlag(e.currentTarget.value as CorrectionFlagCode | '')}
          >
            <option value="">{copy.stage.choose}</option>
            {FLAGS.map((f) => (
              <option key={f} value={f}>
                {copy.stage.flag[f]}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          class="btn-outline-sm"
          id={`${baseId}-open`}
          data-copy-pending="mb5-state"
          disabled={busy || item === '' || flag === ''}
          onClick={() => {
            if (item !== '' && flag !== '') run(() => openCorrection(app.id, item, flag));
          }}
        >
          {copy.stage.correctionAsk}
        </button>
      </div>
      {error !== null && (
        <div class="forgiving-helper" role="alert">
          {error}
        </div>
      )}
    </section>
  );
}

/** The open correction of a line, if any: its row accepts a new file although the application is submitted (the server decides). */
export function useOpenCorrections(app: Application): ReadonlySet<string> {
  const list = useQuery({
    queryKey: [owner(), 'corrections', app.id],
    queryFn: ({ signal }) => listCorrections(app.id, signal),
    retry: false,
    enabled: app.status === 'SUBMITTED',
  });
  return new Set((list.data ?? []).filter((c) => c.status === 'OPEN').map((c) => c.checklist_item_id));
}

/**
 * Stage 8: the clean handover ZIP (`POST /handover/archive`). Made only by the student's click; the link is held in memory for its 5
 * minutes and opened by a second click (never stored, never fetched by script). Refusals (nothing to hand over yet, 3 per hour) are the
 * server's own words.
 */
export function HandoverCard() {
  const shown = locale.value;
  const copy = STUDIO_COPY[shown];
  const [archive, setArchive] = useState<{ readonly data: HandoverArchive; readonly until: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (archive === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [archive]);
  useEffect(() => {
    if (archive !== null) link.current?.focus();
  }, [archive]);

  const prepare = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    createHandoverArchive()
      .then(
        (data) => {
          setArchive({ data, until: Date.now() + data.expires_in * 1000 });
          setNow(Date.now());
        },
        (failure: unknown) => setError(problemLine(failure, copy.failed)),
      )
      .finally(() => setBusy(false));
  };

  const left = archive === null ? 0 : Math.floor((archive.until - now) / 1000);
  const href = archive === null ? null : storageHref(archive.data.download_url, vaultUploadOrigin());
  const live = href !== null && left > 0;
  return (
    <section class="surface-card handover-card" id="handoverCard" aria-labelledby="handoverTitle">
      <h2 class="section-label" id="handoverTitle" data-copy-pending="mb5-state">
        {copy.handover.title}
      </h2>
      <p data-copy-pending="mb5-state">{copy.handover.body}</p>
      {archive !== null && (
        <p role="status" data-copy-pending="mb5-state">
          {live
            ? `${copy.handover.ready(archive.data.entries)} ${copy.handover.expires(left)}`
            : copy.handover.expired}
        </p>
      )}
      <div class="stage-actions">
        {live ? (
          <a
            ref={link}
            href={href}
            class="btn-charcoal-sm"
            id="handoverDownload"
            target="_blank"
            rel="noopener noreferrer"
            data-copy-pending="mb5-state"
          >
            {copy.handover.download}
          </a>
        ) : (
          <button
            type="button"
            class="btn-charcoal-sm"
            id="handoverPrepare"
            data-copy-pending="mb5-state"
            aria-busy={busy ? true : undefined}
            disabled={busy}
            onClick={prepare}
          >
            {busy ? copy.handover.preparing : copy.handover.prepare}
          </button>
        )}
      </div>
      {error !== null && (
        <div class="forgiving-helper" role="alert" id="handoverError">
          {error}
        </div>
      )}
    </section>
  );
}
