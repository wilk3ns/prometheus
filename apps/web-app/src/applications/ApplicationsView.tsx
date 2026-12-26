import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link, useNavigate } from '@tanstack/react-router';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ConsentRow } from '../checkout/ConsentRow';
import { applicationsKey } from '../data';
import { m } from '../i18n';
import { locale } from '../locale';
import { MATCHES_KEY, listMatches, type MatchRow } from '../matches/api';
import { longDate } from '../matches/format';
import { Art9Withdrawal } from '../portal/Art9Withdrawal';
import { NO_ACTIVE } from '../portal/link';
import { failureText, regulated } from '../regulated';
import {
  confirmUpload,
  listApplications,
  readDocument,
  requestUploadUrl,
  type Application,
  type ChecklistLine,
  type LatestDocument,
  type ValidationStatus,
} from './api';
import {
  art9ConsentFor,
  byPhase,
  checkFile,
  consentWithdrawn,
  holdsHealthFile,
  isEssay,
  issueKeys,
  refusalKeyOf,
  sha256Hex,
  submissionProgress,
  timelineIndex,
  TIMELINE,
  uploadGateOf,
} from './checklist';
import { APPS_COPY, requirementName } from './copy';
import { EssayReview } from './EssayReview';
import { ScenarioAModal } from './ScenarioAModal';
import { HandoverCard, StageSection, useOpenCorrections } from './Stage';
import { SwapModal } from './SwapModal';
import { STUDIO_COPY } from '../portal/studio-copy';
import { redeemNotice, startRedeem } from './redeem';
import { abortableSleep, resumeUpload, runUpload, xhrPut, type UploadDeps, type UploadState } from './upload';
import './applications.css';

/**
 * Stage 4 Applications (`/applications`), a PORT of vault mockup/dashboard.html `#viewApplications` + dashboard.js `renderApplications`:
 * the view header (kicker, title, the "Preview Scenario A Policy" button), the pre-checkout `.apps-locked-card`, and one
 * `.surface-card.app-unlocked-card` per paid program (`.card-section-head` with university, program · deadline and the emerald badge, then
 * the `.apps-checklist-ul` rows "N. task" + mono tag). Over the mockup:
 *  - real data: `GET /applications` (status, deadline, the compiled checklist with live states), names from `GET /matches`;
 *  - the workspace the mockup does not draw, in its language (STUDIO, `data-copy-pending`): the status timeline, phase groups
 *    (SUBMISSION / POST_ADMISSION / ON_ARRIVAL), per-row upload (pick or drop, client courtesy check, progress, cancel, retry), scan and
 *    verdict states with COPY-U1 `doc.issue.*` texts, the Art. 9 gate (COPY-U1 `vault.consent.art9_health_upload`, never pre-ticked) and
 *    the in-person health line (COPY-U1 `vault.health.on_arrival_no_upload`), the essay review sheet, and the Stage 6 interim card (M-B5);
 *  - the Scenario A preview button opens the mockup's policy modal (M-B5, ScenarioAModal).
 * No storage: the file, the upload URL and the hash live in memory for one upload.
 */

const FROZEN: ReadonlySet<string> = new Set(['SUBMITTED', 'DECISION_RECEIVED', 'HANDED_OVER']);
const RESOLVING: ReadonlySet<string> = new Set(['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ']);

const uploadDeps: UploadDeps = {
  requestUploadUrl,
  hash: sha256Hex,
  put: xhrPut,
  confirm: confirmUpload,
  read: readDocument,
  sleep: abortableSleep,
  newKey: () => crypto.randomUUID(),
};

/** The Telegram deep-link entry (`/vault/upload#t=`): redeems the held token once, then the Applications view shows the outcome. */
export function VaultUploadView() {
  const navigate = useNavigate();
  useEffect(() => {
    void startRedeem().then(() => navigate({ to: '/applications', replace: true }));
    // once per entry
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const mock = m.value;
  return (
    <section class="view-pane" id="viewApplications" aria-labelledby="viewApplicationsTitle">
      <header class="view-header">
        <p class="view-kicker">{mock['apps.kicker']}</p>
        <h1 class="view-title" id="viewApplicationsTitle">
          {mock['apps.title']}
        </h1>
      </header>
      <div class="app-notice" role="status" data-copy-pending="apps-state">
        <span class="app-spinner" aria-hidden="true" />
        {APPS_COPY[locale.value].redeemWorking}
      </div>
    </section>
  );
}

export function ApplicationsView() {
  const mock = m.value;
  const shown = locale.value;
  const copy = APPS_COPY[shown];
  const apps = useQuery({
    queryKey: applicationsKey(),
    queryFn: ({ signal }) => listApplications(signal),
    retry: false,
    // while a program's requirements are still being resolved, its card follows the server (WF-02 then opens the checklist)
    refetchInterval: (query) =>
      query.state.data?.some((a) => RESOLVING.has(a.status)) === true ? 10_000 : false,
  });

  const list = apps.data ?? [];
  // the program and university names come from the student's matches; asked only when there is an application to name (a student
  // without an intake has no matches: GET /matches answers 404)
  const matches = useQuery({
    queryKey: MATCHES_KEY,
    queryFn: listMatches,
    retry: false,
    enabled: list.length > 0,
  });
  const notice = redeemNotice.value;
  const noticeRef = useRef<HTMLDivElement>(null);
  const [scenarioA, setScenarioA] = useState(false);
  const scenarioButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (notice !== null && notice !== 'working') noticeRef.current?.focus();
  }, [notice]);
  // the redeem outcome is a notice of this visit only
  useEffect(() => () => void (redeemNotice.value = null), []);

  return (
    <section class="view-pane" id="viewApplications" aria-labelledby="viewApplicationsTitle">
      <header class="view-header">
        <div class="view-header-top">
          <div>
            <p class="view-kicker">{mock['apps.kicker']}</p>
            <h1 class="view-title" id="viewApplicationsTitle">
              {mock['apps.title']}
            </h1>
          </div>
          {/* the mockup's Scenario A policy preview (T7 M-B5) */}
          <button
            type="button"
            class="btn-outline-sm"
            id="openScenarioAModalBtn"
            ref={scenarioButton}
            aria-haspopup="dialog"
            onClick={() => setScenarioA(true)}
          >
            {mock['apps.scenarioABtn']}
          </button>
        </div>
      </header>

      {notice !== null && (
        <div
          ref={noticeRef}
          tabIndex={-1}
          class={notice === 'done' || notice === 'working' ? 'app-notice' : 'forgiving-helper'}
          role="status"
          id="vaultLinkNotice"
          data-copy-pending="apps-state"
        >
          <strong>{copy.redeemTitle}</strong>{' '}
          {notice === 'working'
            ? copy.redeemWorking
            : notice === 'done'
              ? copy.redeemDone
              : notice === 'gone'
                ? copy.redeemGone
                : notice === 'unknown'
                  ? copy.redeemUnknown
                  : copy.redeemFailed}
        </div>
      )}

      {apps.isPending && (
        <div class="empty-surface" role="status" data-copy-pending="apps-state">
          <p>{copy.loading}</p>
        </div>
      )}
      {apps.isError && (
        <div class="empty-surface" role="alert" data-copy-pending="apps-state">
          <h2>{copy.failed}</h2>
          <button type="button" class="btn-charcoal-md" onClick={() => void apps.refetch()}>
            {copy.retry}
          </button>
        </div>
      )}

      {/* the mockup's own pre-checkout card: no application yet */}
      {apps.isSuccess && list.length === 0 && (
        <div class="surface-card apps-locked-card" id="appsLockedCard">
          <h2 class="section-heading">{mock['apps.prePayTitle']}</h2>
          <p class="view-sub">{mock['apps.prePayDesc']}</p>
          <div class="apps-locked-actions">
            <Link to="/checkout" className="btn-charcoal-md" activeProps={NO_ACTIVE}>
              {mock['apps.goCheckout']}
            </Link>
          </div>
        </div>
      )}

      {list.map((app) => (
        <ApplicationCard
          key={app.id}
          app={app}
          match={matchOf(matches.data?.matches, app)}
          applications={list}
          matches={matches.data?.matches ?? []}
        />
      ))}

      {/* Stage 8: the clean handover ZIP, once an application has been submitted */}
      {list.some((a) => FROZEN.has(a.status)) && <HandoverCard />}

      {scenarioA && (
        <ScenarioAModal onClose={() => setScenarioA(false)} returnFocus={scenarioButton.current} />
      )}
    </section>
  );
}

const matchOf = (rows: readonly MatchRow[] | undefined, app: Application): MatchRow | undefined =>
  rows?.find((r) => r.program_id === app.program_id && r.admission_season === app.admission_season);

/** Before the submission pack locks it, a paid program can be changed (OPS_REVIEW_REQ: the self-swap option of the tranche). */
const SWAPPABLE: ReadonlySet<string> = new Set(['OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT']);

function ApplicationCard(props: {
  readonly app: Application;
  readonly match: MatchRow | undefined;
  readonly applications: readonly Application[];
  readonly matches: readonly MatchRow[];
}) {
  const mock = m.value;
  const shown = locale.value;
  const copy = APPS_COPY[shown];
  const app = props.app;
  const titleId = `app-${app.id}-title`;
  // the names the server returns with the application (ENG-T7 M-Q B), not a match row the student may no longer have
  const university = app.university_name;
  const program: string | null = app.program_name;
  const deadline = app.official_deadline_at ?? props.match?.app_window_close_at ?? null;
  const resolving = RESOLVING.has(app.status);
  const frozen = FROZEN.has(app.status) || app.swap_locked_at !== null;
  const progress = submissionProgress(app);
  const step = timelineIndex(app.status);
  const corrections = useOpenCorrections(app);
  const [swapping, setSwapping] = useState(false);
  const swapOpener = useRef<HTMLElement | null>(null);
  const canSwap = SWAPPABLE.has(app.status) && app.swap_locked_at === null;
  const openSwap = canSwap
    ? (): void => {
        swapOpener.current = document.activeElement as HTMLElement | null;
        setSwapping(true);
      }
    : undefined;
  let n = 0;

  return (
    <article class="surface-card app-unlocked-card" id={`app-${app.id}`} aria-labelledby={titleId}>
      <div class="card-section-head">
        <div>
          <strong id={titleId}>{university}</strong>
          <div class="match-uni-sub">
            {[program, deadline === null ? null : copy.deadline(longDate(shown, deadline))]
              .filter((x): x is string => x !== null)
              .join(' · ')}
          </div>
        </div>
        {resolving ? (
          <span class="mono-tag-amber" data-copy-pending="apps-state">
            {copy.status[app.status] ?? app.status}
          </span>
        ) : (
          <span class="mono-tag-emerald">{mock['apps.unlockedBadge']}</span>
        )}
      </div>

      <ol class="app-timeline" aria-label={copy.timelineLabel} data-copy-pending="apps-state">
        {TIMELINE.map((status, i) => (
          <li
            key={status}
            class={i < step ? 'is-done' : i === step ? 'is-current' : undefined}
            aria-current={i === step ? 'step' : undefined}
          >
            <span class="app-timeline-dot" aria-hidden="true" />
            <span class="app-timeline-label">{copy.timeline[i]}</span>
          </li>
        ))}
      </ol>

      {resolving ? (
        <p class="app-status-note" role="status" data-copy-pending="apps-state">
          <span class="app-spinner" aria-hidden="true" />
          {app.status === 'OPS_REVIEW_REQ' ? copy.opsReviewBody : copy.resolvingBody}
        </p>
      ) : null}
      {resolving && openSwap !== undefined && (
        <div class="stage-actions">
          <button
            type="button"
            class="btn-outline-sm"
            data-swap=""
            data-copy-pending="mb5-state"
            aria-haspopup="dialog"
            onClick={openSwap}
          >
            {STUDIO_COPY[shown].swap.button}
          </button>
        </div>
      )}
      {resolving ? null : (
        <>
          <div class="app-status-row" data-copy-pending="apps-state">
            <span class="mono-tag-stone">{copy.status[app.status] ?? app.status}</span>
            {progress.total > 0 && (
              <span class="app-progress-text">{copy.progress(progress.done, progress.total)}</span>
            )}
          </div>
          {frozen && (
            <p class="app-status-note" data-copy-pending="apps-state">
              {copy.frozen}
            </p>
          )}
          {byPhase(app).map((group) => (
            <section class="app-phase" key={group.phase} aria-labelledby={`${app.id}-${group.phase}`}>
              <h3 class="app-phase-head" id={`${app.id}-${group.phase}`} data-copy-pending="apps-state">
                {copy.phase[group.phase]}
              </h3>
              <p class="app-phase-note" data-copy-pending="apps-state">
                {copy.phaseNote[group.phase]}
              </p>
              <ul class="apps-checklist-ul">
                {group.lines.map((line) => {
                  n += 1;
                  // a submitted document with an open correction takes its corrected file (FO-T6-2; the server decides)
                  return (
                    <ChecklistItem
                      key={line.id}
                      index={n}
                      app={app}
                      line={line}
                      frozen={frozen && !corrections.has(line.id)}
                    />
                  );
                })}
              </ul>
            </section>
          ))}
          <StageSection app={app} onSwap={openSwap} />
        </>
      )}
      {swapping && (
        <SwapModal
          app={app}
          applications={props.applications}
          matches={props.matches}
          university={[university, program].filter((x) => x !== null).join(' — ')}
          onClose={() => setSwapping(false)}
          returnFocus={swapOpener.current}
        />
      )}
    </article>
  );
}

function tagOf(
  copy: (typeof APPS_COPY)[UiLocale],
  line: ChecklistLine,
  upload: UploadState,
  inPerson: boolean,
  restored: LatestDocument | null,
): { readonly cls: string; readonly text: string } {
  // after a reload the server's latest document of the line speaks for a run this tab no longer holds (ENG-T7 M-Q B)
  if (
    restored !== null &&
    (restored.validation_status === 'PENDING' || restored.validation_status === 'VALIDATING')
  )
    return { cls: 'mono-tag-cobalt', text: copy.tag.checking };
  if (restored?.validation_status === 'REJECTED') return { cls: 'mono-tag-crimson', text: copy.tag.rejected };
  if (restored?.validation_status === 'NEEDS_HUMAN_GLANCE')
    return { cls: 'mono-tag-amber', text: copy.tag.glance };
  if (upload.kind === 'preparing' || upload.kind === 'uploading')
    return { cls: 'mono-tag-cobalt', text: copy.tag.uploading };
  if (upload.kind === 'confirming' || upload.kind === 'validating')
    return { cls: 'mono-tag-cobalt', text: copy.tag.checking };
  if (upload.kind === 'verdict' && upload.document.validation_status === 'REJECTED')
    return { cls: 'mono-tag-crimson', text: copy.tag.rejected };
  if (upload.kind === 'verdict' && upload.document.validation_status === 'NEEDS_HUMAN_GLANCE')
    return { cls: 'mono-tag-amber', text: copy.tag.glance };
  if (line.status === 'VALIDATED') return { cls: 'mono-tag-emerald', text: copy.tag.validated };
  if (upload.kind === 'verdict' && upload.document.validation_status === 'VALIDATED')
    return { cls: 'mono-tag-emerald', text: copy.tag.validated };
  if (line.status === 'WAIVED') return { cls: 'mono-tag-stone', text: copy.tag.waived };
  if (line.status === 'NEEDS_REVISION') return { cls: 'mono-tag-amber', text: copy.tag.revision };
  if (inPerson) return { cls: 'mono-tag-stone', text: copy.tag.onArrival };
  return { cls: 'mono-tag-stone', text: copy.tag.missing };
}

function ChecklistItem(props: {
  readonly index: number;
  readonly app: Application;
  readonly line: ChecklistLine;
  readonly frozen: boolean;
}) {
  const shown = locale.value;
  const copy = APPS_COPY[shown];
  const queryClient = useQueryClient();
  const { app, line } = props;
  const name = requirementName(shown, line.requirement_code);
  const gate = uploadGateOf(line);
  const latest = line.latest_document;
  const [held, setUpload] = useState<UploadState>({ kind: 'idle' });
  // a withdrawal (from any line, or Settings) erased the document this tab still holds a verdict for: the line is simply open again
  const upload: UploadState =
    held.kind === 'verdict' &&
    latest !== null &&
    latest.id === held.document.id &&
    consentWithdrawn(latest.reason_codes)
      ? { kind: 'idle' }
      : held;
  const [refusal, setRefusal] = useState<'TYPE' | 'SIZE' | 'EMPTY' | null>(null);
  // the language the Art. 9 consent was given in: the consent binds the text shown, so a language switch asks again (the row remounts
  // unticked by its key below, and a consent given in another language no longer counts)
  const [consentedIn, setConsentedIn] = useState<UiLocale | null>(null);
  const consented = consentedIn === shown;
  const [declined, setDeclined] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [essay, setEssay] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const run = useRef<AbortController | null>(null);
  const lastFile = useRef<File | null>(null);
  const pickButton = useRef<HTMLButtonElement>(null);
  const essayButton = useRef<HTMLButtonElement>(null);
  const baseId = `item-${app.id}-${line.id}`;
  // R4c M-23: every run spends the consent it was given (the box remounts unticked under a new key after each run)
  const [runs, setRuns] = useState(0);
  // R4c N-U 2: focus goes back to the picker once it is rendered again (it is not in the DOM while the run is busy)
  const refocus = useRef(false);

  useEffect(() => () => run.current?.abort(), []);

  const busy =
    upload.kind === 'preparing' ||
    upload.kind === 'uploading' ||
    upload.kind === 'confirming' ||
    upload.kind === 'validating';
  const cancellable = upload.kind === 'preparing' || upload.kind === 'uploading';
  const done = line.status === 'VALIDATED' || line.status === 'WAIVED';
  const canUpload = !props.frozen && gate !== 'IN_PERSON' && line.status !== 'WAIVED';
  const gated = gate === 'ART9_CONSENT' && !consented;
  useEffect(() => {
    if (!refocus.current || upload.kind !== 'idle') return;
    refocus.current = false;
    pickButton.current?.focus();
  }, [upload.kind]);

  const start = (file: File): void => {
    setRefusal(null);
    const check = checkFile(file);
    if (!check.ok) {
      setRefusal(check.why);
      return;
    }
    if (gated || busy || !canUpload) return;
    lastFile.current = file;
    // R4c M-23: the consent is spent by this run; the next upload of the line asks for it again (gate state and box are one source)
    if (gate === 'ART9_CONSENT') {
      setConsentedIn(null);
      setRuns((n) => n + 1);
    }
    // R4c H-3: a HEALTH line's upload-url carries the consent ticked for the text shown, in the language shown (the server refuses
    // a HEALTH upload without it, and a hash that is not of that text)
    const art9Consent = gate === 'ART9_CONSENT' ? art9ConsentFor(shown) : undefined;
    follow((signal) =>
      runUpload(
        {
          file,
          mime: check.mime,
          slotGroupId: line.slot_group_id,
          ...(art9Consent === undefined ? {} : { art9Consent }),
        },
        uploadDeps,
        setUpload,
        signal,
      ),
    );
  };

  /** Runs one upload (or its resumed second half) and re-reads the checklist on a verdict. */
  const follow = (go: (signal: AbortSignal) => Promise<UploadState>): void => {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    void go(controller.signal).then((final) => {
      if (controller.signal.aborted) {
        setUpload({ kind: 'idle' });
        return;
      }
      // a verdict changes the checklist (a VALIDATED document is linked to every line of its slot group): the server's list again
      if (final.kind === 'verdict') void queryClient.invalidateQueries({ queryKey: applicationsKey() });
    });
  };

  /** R4c M-25: a failure after the PUT resumes that document (same confirm key / keep reading); before it, the file is sent again. */
  const retry = (): void => {
    if (upload.kind !== 'failed') return;
    const resume = upload.resume;
    if (resume !== undefined) {
      follow((signal) => resumeUpload(resume, uploadDeps, setUpload, signal));
      return;
    }
    // N-AB: a health upload's consent was spent by the failed run: Retry says so by taking the person to the consent box (fail closed)
    if (gated) {
      document.getElementById(`${baseId}-art9-box`)?.focus();
      return;
    }
    if (lastFile.current !== null) start(lastFile.current);
  };

  const cancel = (): void => {
    run.current?.abort();
    refocus.current = true;
    setUpload({ kind: 'idle' });
  };

  // the verdict of this tab's run, else (idle, line not yet done) the server's latest document of the line: a rejected or pending
  // document survives a reload (ENG-T7 M-Q B `latest_document`)
  const restored =
    upload.kind === 'idle' &&
    line.status !== 'VALIDATED' &&
    line.status !== 'WAIVED' &&
    latest !== null &&
    !consentWithdrawn(latest.reason_codes)
      ? latest
      : null;
  const verdict: {
    readonly validation_status: ValidationStatus;
    readonly reason_codes: readonly string[];
  } | null = upload.kind === 'verdict' ? upload.document : restored;
  const issues =
    verdict?.validation_status === 'REJECTED' ? issueKeys(verdict.reason_codes, refusalKeyOf) : null;
  const glanceKeys =
    verdict?.validation_status === 'NEEDS_HUMAN_GLANCE' ? issueKeys(verdict.reason_codes).keys : [];
  const failed = upload.kind === 'failed' ? failureText(upload.failure) : null;
  const tag = tagOf(copy, line, upload, gate === 'IN_PERSON', restored);
  const essayDocument =
    isEssay(line.requirement_code) && line.status === 'VALIDATED' && line.document !== null
      ? line.document
      : null;
  const showPicker = canUpload && !busy && (!done || line.status === 'VALIDATED') && !declined;
  // a line's own due date is said only where it differs from the application's deadline (the card head already states that one)
  const due =
    line.due_at !== null && !done && line.due_at !== app.official_deadline_at
      ? `${copy.docsDue(longDate(shown, line.due_at))} · `
      : '';

  return (
    <li class="app-check-item" id={baseId}>
      <div class="app-check-row">
        <span id={`${baseId}-name`}>
          {`${String(props.index)}. ${name}`}
          {!line.is_mandatory && (
            <span class="app-check-optional" data-copy-pending="apps-state">
              {` · ${copy.optional}`}
            </span>
          )}
        </span>
        <span class="app-check-tags">
          {line.document?.pades_present === true && line.status === 'VALIDATED' && (
            <span class="mono-tag-cobalt" data-copy-pending="apps-state">
              {copy.tag.pades}
            </span>
          )}
          <span class={tag.cls} data-copy-pending="apps-state" id={`${baseId}-tag`}>
            {tag.text}
          </span>
        </span>
      </div>

      {gate === 'IN_PERSON' && (
        <p class="app-check-detail">{regulated('vault.health.on_arrival_no_upload')}</p>
      )}
      {line.status === 'WAIVED' && (
        <p class="app-check-detail" data-copy-pending="apps-state">
          {copy.waivedBody}
        </p>
      )}
      {line.status === 'NEEDS_REVISION' && upload.kind === 'idle' && (
        <p class="app-check-detail is-amber" data-copy-pending="apps-state">
          {copy.revisionBody}
        </p>
      )}

      {/* live states of this upload */}
      <div class="app-check-live" role="status" aria-live="polite">
        {upload.kind === 'preparing' && <span data-copy-pending="apps-state">{copy.preparing}</span>}
        {/* R4c N-U 1: the live line speaks in quarter steps; the bar below shows every percent without announcing it */}
        {upload.kind === 'uploading' && (
          <span data-copy-pending="apps-state">
            {copy.uploadingPct(Math.floor(upload.percent / 25) * 25)}
          </span>
        )}
        {upload.kind === 'confirming' && <span data-copy-pending="apps-state">{copy.confirming}</span>}
        {upload.kind === 'validating' && (
          <span data-copy-pending="apps-state">
            <span class="app-spinner" aria-hidden="true" />
            {upload.long ? copy.validatingLong : copy.validating}
          </span>
        )}
        {verdict?.validation_status === 'VALIDATED' && line.status !== 'VALIDATED' && (
          <span data-copy-pending="apps-state">{copy.validated}</span>
        )}
      </div>

      {issues !== null && (
        <div class="app-issue is-crimson" role="alert">
          <strong data-copy-pending="apps-state">{copy.rejectedBody}</strong>
          <ul>
            {issues.keys.map((key) => (
              <li key={key}>{regulated(key)}</li>
            ))}
            {(issues.unnamed || issues.keys.length === 0) && (
              <li data-copy-pending="apps-state">{copy.rejectedGeneric}</li>
            )}
          </ul>
        </div>
      )}
      {verdict?.validation_status === 'NEEDS_HUMAN_GLANCE' && (
        <div class="app-issue" role="status">
          {glanceKeys.length > 0 ? (
            glanceKeys.map((key) => <p key={key}>{regulated(key)}</p>)
          ) : (
            <p data-copy-pending="apps-state">{copy.glanceBody}</p>
          )}
        </div>
      )}
      {upload.kind === 'uploading' && (
        <span class="app-upload-progress" aria-hidden="true">
          <progress max={100} value={upload.percent} />
        </span>
      )}

      {failed !== null && upload.kind === 'failed' && (
        <div class="app-issue is-crimson" role="alert" data-copy-pending="apps-state">
          <strong>{copy.failedStep[upload.step]}</strong> {failed.body}{' '}
          {(upload.resume !== undefined || lastFile.current !== null) && (
            <button type="button" class="text-action-btn" id={`${baseId}-retry`} onClick={retry}>
              {copy.retry}
            </button>
          )}
        </div>
      )}
      {refusal !== null && (
        <div class="app-issue is-crimson" role="alert">
          {refusal === 'TYPE' ? (
            regulated('doc.issue.invalid_format_or_corrupt')
          ) : (
            <span data-copy-pending="apps-state">{refusal === 'SIZE' ? copy.tooLarge : copy.empty}</span>
          )}
        </div>
      )}

      {/* GDPR Art. 9: health data before arrival needs the explicit, never pre-ticked COPY-U1 consent before any byte is sent */}
      {/* R4c M-23: shown wherever the picker is (a validated health document is replaced through the same consent) */}
      {canUpload && gate === 'ART9_CONSENT' && !declined && !busy && (
        <div class="app-art9" id={`${baseId}-art9`}>
          <p class="app-art9-title" data-copy-pending="apps-state">
            {copy.art9Title}
          </p>
          <ConsentRow
            key={`${shown}:${line.id}:${String(runs)}`}
            rowId={`${baseId}-art9-row`}
            id={`${baseId}-art9-box`}
            variant="tinted"
            onChange={(checked) => setConsentedIn(checked ? shown : null)}
          >
            {regulated('vault.consent.art9_health_upload')}
          </ConsentRow>
          <button
            type="button"
            class="text-action-btn"
            data-copy-pending="apps-state"
            onClick={() => {
              setDeclined(true);
              setConsentedIn(null);
            }}
          >
            {copy.art9Decline}
          </button>
        </div>
      )}
      {declined && (
        <p class="app-check-detail" role="status" data-copy-pending="apps-state">
          {copy.art9Declined}{' '}
          <button type="button" class="text-action-btn" onClick={() => setDeclined(false)}>
            {copy.upload}
          </button>
        </p>
      )}

      {gate === 'ART9_CONSENT' && <Art9Withdrawal available={holdsHealthFile(line) && !busy} />}

      {showPicker && (
        <div
          class={`app-drop${dragging ? ' is-dragging' : ''}`}
          onDragOver={(event) => {
            if (gated) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            const file = event.dataTransfer?.files[0];
            if (file !== undefined && !gated) start(file);
          }}
        >
          <input
            ref={input}
            type="file"
            id={`${baseId}-file`}
            class="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file !== undefined) start(file);
            }}
          />
          <button
            ref={pickButton}
            type="button"
            class="btn-outline-sm"
            id={`${baseId}-pick`}
            aria-describedby={`${baseId}-name ${baseId}-limits`}
            disabled={gated}
            data-copy-pending="apps-state"
            onClick={() => input.current?.click()}
          >
            {line.status === 'VALIDATED' || line.status === 'NEEDS_REVISION' || verdict !== null
              ? copy.replace
              : copy.upload}
          </button>
          <span class="app-drop-hint" id={`${baseId}-limits`} data-copy-pending="apps-state">
            {`${due}${copy.dropHint} · ${copy.limits}`}
          </span>
        </div>
      )}
      {cancellable && (
        <button
          type="button"
          class="btn-outline-sm app-cancel"
          onClick={cancel}
          data-copy-pending="apps-state"
        >
          {copy.cancel}
        </button>
      )}

      {essayDocument !== null && (
        <div class="app-essay-row">
          <button
            ref={essayButton}
            type="button"
            class="btn-outline-sm"
            id={`${baseId}-essay`}
            data-copy-pending="apps-state"
            onClick={() => setEssay(true)}
          >
            {copy.essayReview}
          </button>
        </div>
      )}
      {essay && essayDocument !== null && (
        <EssayReview
          documentId={essayDocument.id}
          applicationId={app.id}
          title={name}
          returnFocus={essayButton.current}
          onClose={() => setEssay(false)}
        />
      )}
    </li>
  );
}
