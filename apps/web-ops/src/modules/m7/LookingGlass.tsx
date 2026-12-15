import { apiPath } from '@prometheus/api-client';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/preact-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { replayQuery, streamPagesQuery, type FeedbackEvent } from '../../data';
import { showToast } from '../../toast';
import { ConfirmModal, useDialogSubject } from '../../ui/actions';
import styles from '../../ui/ops.module.css';
import { Drawer } from '../../ui/overlays';
import { RedactModal } from './RedactModal';
import { Loading, NotMeasured, Note, ProblemNote } from '../../ui/states';
import { STEP_OF_SUBJECT, m7Cohort, m8Highlight } from '../state';
import { stepNum } from '../m8/model';
import { LOOP_NOTE_CODES, offsetStamp } from './model';

/** docs/11 L229 / mockup `.m7-cb-cell`: three LEADING indicators that warn before a breaker trips. No route computes one (C-17). */
export const PRE_BREAKERS = ['Pre-CB-01', 'Pre-CB-04', 'Pre-CB-06'] as const;

/** The drawn heatmap (mockup HEATMAP_ROWS / HEATMAP_AXES, docs/11 L230): six AI stages by five signal axes. */
export const HEATMAP_STAGES = [
  'S1 Voice / Chat Intake',
  'S2 Match & Triage',
  'S4 Deep Wiki & Citations',
  'S5 VLM Document Vault',
  'S6 Chrome Co-Pilot',
  'S7 AI Counselor & Inbox',
] as const;
export const HEATMAP_AXES = ['Accuracy', 'AZ/RU Lang', 'Latency', 'UX Clarity', 'Trust/Legal'] as const;

/**
 * Module 7 — Experience Looking Glass (docs/08 Module 7, docs/11), PORT of mockup `#viewModule7` on the ops-api. The health strip (four KPI
 * cells and the three leading Pre-CB indicators) and the 6 x 5 friction heatmap are drawn as the mockup draws them and say "not measured":
 * no route serves those measures (C-5, C-17). The triage stream and the replay drawer come from `GET /looking-glass/stream` and
 * `/events/:id/replay` (FULL roles only, lock L8), with the loop actions: escalate, close the loop, redact a comment (WebAuthn step-up).
 */
export function LookingGlass() {
  const { caps } = useMe();
  const navigate = useNavigate();
  const cohort = m7Cohort.value;
  const canStream = caps.has('LG_FULL_READ');
  const canM8 = caps.has('OBS_CORE_READ');
  const subject = cohort?.subject ?? null;
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayId, setReplayId] = useState<string | null>(null);

  const jumpToFunnel = (step: number) => {
    m8Highlight.value = [step, step];
    void navigate({ to: '/m8' });
    showToast('OBSERVATORY BRIDGE', `Highlighted funnel step ${stepNum(step)} in Module 8 Zone 2.`);
  };

  return (
    <section class="module-view is-active" id="viewModule7" aria-label="Module 7: Experience Looking Glass">
      <div class="workspace-pad">
        {cohort === null ? null : (
          <div class="cohort-banner" id="observatoryCohortBanner" role="status" aria-live="polite">
            <div class="cohort-banner-left">
              <span class="cohort-banner-tag mono">FROM OBSERVATORY (M8)</span>
              <span class="cohort-banner-text" id="observatoryBannerText">
                Filtered from Observatory: {cohort.label}
              </span>
            </div>
            <button
              type="button"
              class="btn-neutral btn-xs"
              id="clearCohortBannerBtn"
              onClick={() => {
                m7Cohort.value = null;
              }}
            >
              Clear Filter
            </button>
          </div>
        )}

        <div class="module-head">
          <div>
            <div class="module-kicker mono">MODULE 07 &middot; AI EXPERIENCE FORENSICS &middot; ADR-11</div>
            <h1 class="module-title">Experience Looking Glass</h1>
          </div>
          <div class="module-head-meta">
            {/* as drawn (H-3R): the monthly cost is not served, so its value says so */}
            <span class="meta-pill mono" data-testid="m7-head-pill">
              SCRUBBED-ONLY &middot; ZERO AUDIO DEFAULT &middot; $/mo NOT MEASURED
            </span>
            {canM8 ? (
              <button
                type="button"
                class="btn-neutral btn-xs"
                id="m7JumpM8Btn"
                onClick={() => void navigate({ to: '/m8' })}
              >
                <span aria-hidden="true">&larr;</span>
                <span>Back to Observatory (M8)</span>
              </button>
            ) : null}
          </div>
        </div>

        <section class="pulse-slab m7-health-slab" aria-label="AI Health and Sentiment Strip">
          <div class="m7-health-grid">
            {/* the mockup's four instrument cells (docs/11 L229): no route serves any of them yet, so each says so in its place (R5a H-3) */}
            {[
              'AI TRUST INDEX',
              'OPEN P1 FRICTION PINS',
              'VLM INLINE EDIT RATE',
              'FRICTION-CORRELATED LATENCY',
            ].map((label) => (
              <div key={label} class="pulse-cell" data-testid="health-not-measured">
                <div class="pulse-label mono">{label}</div>
                <div class="pulse-val-row">
                  <span class="pulse-val mono">—</span>
                  <span class="delta-chip delta-chip--neutral mono">NOT MEASURED</span>
                </div>
              </div>
            ))}
            <div class="pulse-cell m7-cb-cell">
              <div class="pulse-label mono">LEADING CIRCUIT BREAKERS</div>
              {/* the leading (pre-trip) indicators; the live breaker states are Module 2's board, never this cell (R5a H-3R) */}
              <div class="cb-badges-row" data-testid="pre-breakers">
                {PRE_BREAKERS.map((b) => (
                  <span key={b} class="semantic-pill semantic-pill--neutral mono">
                    {b} not measured
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        <section class="m7-split-grid" aria-label="Friction Heatmap and Triage Stream">
          <article class="editorial-slab">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">ZONE 02 &middot; 6 AI STAGES &times; 5 SIGNAL AXES</div>
                <h2 class="slab-title">Per-Stage Friction Heatmap</h2>
              </div>
              <div class="heatmap-legend mono">
                <span class="hm-leg">
                  <i class="hm-box hm-box--low" />
                  &lt;2%
                </span>
                <span class="hm-leg">
                  <i class="hm-box hm-box--amber" />
                  2&ndash;5.9%
                </span>
                <span class="hm-leg">
                  <i class="hm-box hm-box--crimson" />
                  &ge;6%
                </span>
              </div>
            </div>
            {/* the drawn words, presented as inert: no cell is measured to click (pending founder ruling) */}
            <p
              class="slab-hint"
              aria-disabled="true"
              title="Inert: the cells are not measured yet"
              data-testid="inert-hint"
            >
              Click any cell to cross-filter Cluster Triage Cards &amp; Live Stream (`150ms`). Click again to
              clear.
            </p>
            {/* the stage × signal-axis friction rates are not served (the overview counts subject × surface sentiment, a different measure): every cell says so (H-3R, C-5) */}
            <div class="heatmap-scroll" tabIndex={0} role="region" aria-label="Per-stage friction heatmap">
              <table class="heatmap-table" id="m7HeatmapTable" data-testid="heatmap">
                <thead>
                  <tr>
                    <th>AI Stage</th>
                    {HEATMAP_AXES.map((a) => (
                      <th key={a}>{a}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {HEATMAP_STAGES.map((stage) => (
                    <tr key={stage}>
                      <td class="heatmap-stage-cell">{stage}</td>
                      {HEATMAP_AXES.map((a) => (
                        <td key={a} class="cohort-cell--masked" title={`${stage} × ${a}: not measured`}>
                          not measured
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </article>

          <article class={`editorial-slab m7-stream-slab ${styles.shrink}`}>
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">ZONE 03 &middot; SQL-VERIFIED CLUSTERS &amp; LIVE STREAM</div>
                <h2 class="slab-title">Triage Queue</h2>
              </div>
              {canStream ? (
                <div
                  class="seg-group seg-group--xs"
                  id="m7StreamFilter"
                  role="group"
                  aria-label="Stream filter"
                >
                  <button type="button" class="seg-btn is-active" aria-pressed="true">
                    All
                  </button>
                  {/* the mockup's P1 and Lab Live cuts: the server assigns no severity to a feedback event and runs no Lab, so they show, disabled */}
                  <button
                    type="button"
                    class="seg-btn"
                    disabled
                    title="Not available yet: feedback events carry no P1 severity"
                  >
                    P1
                  </button>
                  <button
                    type="button"
                    class="seg-btn"
                    disabled
                    title="Not available yet: there is no live Lab feed"
                  >
                    Lab Live
                  </button>
                </div>
              ) : null}
            </div>
            {canStream ? (
              <TriageStream
                subject={subject}
                canM8={canM8}
                onReplay={(id) => {
                  setReplayId(id);
                  setReplayOpen(true);
                }}
                onFunnel={jumpToFunnel}
              />
            ) : (
              <Note testId="restricted">
                The event stream names applicants and shows their comments: it is open to roles with full
                Looking Glass access only (lock L8).
              </Note>
            )}
          </article>
        </section>
      </div>

      <ReplayDrawer
        open={replayOpen}
        eventId={replayId}
        onClose={() => setReplayOpen(false)}
        canLoop={caps.has('LG_LOOP_WORK')}
        canRedact={caps.has('FEEDBACK_COMMENT_REDACT')}
      />
    </section>
  );
}

function TriageStream({
  subject,
  canM8,
  onReplay,
  onFunnel,
}: {
  readonly subject: string | null;
  readonly canM8: boolean;
  readonly onReplay: (id: string) => void;
  readonly onFunnel: (step: number) => void;
}) {
  const stream = useInfiniteQuery(streamPagesQuery(subject));
  if (stream.isPending) return <Loading what="the feedback stream" />;
  if (stream.isError) return <ProblemNote error={stream.error} onRetry={() => void stream.refetch()} />;
  const all = stream.data.pages.flatMap((p) => p.events);
  const shown = all;
  return (
    <>
      <div class="triage-count-line mono" id="m7StreamCount" aria-live="polite">
        Showing {shown.length} of {all.length} items
      </div>
      <div class="triage-list" id="m7TriageList">
        {shown.length === 0 ? (
          <div class="triage-empty">
            No friction items match the current cell/cohort filter. Clear filter.
          </div>
        ) : (
          shown.map((e) => (
            <TriageCard key={e.id} event={e} canM8={canM8} onReplay={onReplay} onFunnel={onFunnel} />
          ))
        )}
      </div>
      {stream.hasNextPage ? (
        <button
          type="button"
          class="link-btn mono"
          disabled={stream.isFetchingNextPage}
          onClick={() => void stream.fetchNextPage()}
        >
          {stream.isFetchingNextPage ? 'Loading…' : 'Load older events'}
        </button>
      ) : null}
    </>
  );
}

function TriageCard({
  event,
  canM8,
  onReplay,
  onFunnel,
}: {
  readonly event: FeedbackEvent;
  readonly canM8: boolean;
  readonly onReplay: (id: string) => void;
  readonly onFunnel: (step: number) => void;
}) {
  const resolved = event.loop_resolved_at !== null;
  const step = STEP_OF_SUBJECT[event.subject_type];
  return (
    <article class={`triage-card${resolved ? ' triage-card--resolved' : ''}`}>
      {/* the drawn head now carries the not-measured slots: it wraps in the 40% column instead of widening the page (1024 px) */}
      <div class={`triage-card-head ${styles.wrapRow}`}>
        <div class={`triage-meta-left ${styles.wrapRow}`}>
          {/* the server assigns a feedback event no severity: the only dot drawn is the loop the server closed (R5a H-3) */}
          {resolved ? <span class="sev-dot sev-dot--resolved" aria-hidden="true" /> : null}
          {/* the drawn pill is the severity (P1/P2): the server assigns a feedback event none (H-3R) */}
          {resolved ? (
            <span class="semantic-pill semantic-pill--emerald mono">RESOLVED ✓</span>
          ) : (
            <span class="semantic-pill semantic-pill--neutral mono">SEVERITY NOT MEASURED</span>
          )}
          <span class={`semantic-pill semantic-pill--neutral mono ${styles.pillWrap}`}>
            {event.subject_type} &middot; {event.surface_code}
          </span>
        </div>
        <span class="mono muted-xs">— paid affected (not measured)</span>
      </div>
      <h3 class={`triage-title ${styles.codeTitle}`}>
        {event.reason_codes.length === 0 ? 'No reason code given' : event.reason_codes.join(' · ')}
      </h3>
      {event.comment === null ? null : (
        <blockquote class="triage-quote">&ldquo;{event.comment}&rdquo;</blockquote>
      )}
      <div class="triage-card-footer">
        {canM8 && step !== undefined ? (
          <button type="button" class="triage-impact-link mono" onClick={() => onFunnel(step)}>
            View Funnel Drop Impact &#8599;
          </button>
        ) : (
          <span />
        )}
        <button type="button" class="btn-neutral btn-xs" onClick={() => onReplay(event.id)}>
          Inspect Replay &rarr;
        </button>
      </div>
    </article>
  );
}

function ReplayDrawer({
  open,
  eventId,
  onClose,
  canLoop,
  canRedact,
}: {
  readonly open: boolean;
  readonly eventId: string | null;
  readonly onClose: () => void;
  readonly canLoop: boolean;
  readonly canRedact: boolean;
}) {
  const queryClient = useQueryClient();
  const replay = useQuery({ ...replayQuery(eventId ?? ''), enabled: eventId !== null });
  const [redactOpen, setRedactOpen] = useState(false);
  const loop = useDialogSubject<string>();
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['looking-glass'] });
  };
  // R5a H-1: an open modal of one event never carries over to the next event the drawer shows
  useEffect(() => {
    setRedactOpen(false);
  }, [eventId]);
  const ev = replay.data?.event;
  const resolved = ev?.loop_resolved_at !== null && ev?.loop_resolved_at !== undefined;
  const redactable = ev !== undefined && ev.comment !== null && ev.comment !== '[REMOVED]';
  const provenance =
    ev === undefined
      ? null
      : {
          subject_type: ev.subject_type,
          target_id: ev.target_id,
          surface_code: ev.surface_code,
          route: ev.route,
          prompt_version: ev.prompt_version,
          respondent_role: ev.respondent_role,
          sentiment: ev.sentiment,
          created_at: ev.created_at,
        };
  return (
    <>
      <Drawer
        open={open}
        onClose={onClose}
        kicker={
          ev === undefined
            ? 'FEEDBACK EVENT REPLAY'
            : `${ev.id.slice(0, 8)} · ${ev.subject_type} · PAID AFFECTED NOT MEASURED`
        }
        title={
          ev === undefined
            ? 'Interaction Replay'
            : ev.reason_codes.length === 0
              ? 'Feedback event'
              : ev.reason_codes.join(' · ')
        }
        footer={
          ev === undefined ? null : (
            <>
              <div class="drawer-footer-left">
                <button
                  type="button"
                  class="btn-neutral btn-xs"
                  disabled
                  title="Not available yet: the replay names no Wiki rule"
                >
                  Open Wiki Rule
                </button>
                <button
                  type="button"
                  class="btn-neutral btn-xs"
                  disabled
                  title="Not available yet: the ops-api has no eval-case export"
                >
                  Export Eval Case
                </button>
                {canRedact && redactable ? (
                  <button type="button" class="btn-neutral btn-xs" onClick={() => setRedactOpen(true)}>
                    Redact Comment…
                  </button>
                ) : null}
              </div>
              {resolved ? (
                <span class="semantic-pill semantic-pill--emerald mono">RESOLVED &middot; LOOP CLOSED ✓</span>
              ) : canLoop ? (
                <button type="button" class="btn-ember" data-cta="primary" onClick={() => loop.show(ev.id)}>
                  Escalate / Mark Fixed &rarr;
                </button>
              ) : null}
            </>
          )
        }
      >
        {eventId === null ? null : replay.isPending ? (
          <Loading what="the replay" />
        ) : replay.isError ? (
          <ProblemNote error={replay.error} onRetry={() => void replay.refetch()} />
        ) : (
          <>
            {replay.data.event.comment === null ? null : (
              <div class="triage-quote">&ldquo;{replay.data.event.comment}&rdquo;</div>
            )}
            <NotMeasured what="The replay artifact (voice transcript, document crop, co-pilot fields or Wiki diff)" />
            <div class="vlm-doc-preview">
              <div class="sub-block-head">
                <span class="mono muted-xs">EVENT PROVENANCE &middot; SCRUBBED &middot; ZERO RAW VAULT</span>
                <span class="semantic-pill semantic-pill--neutral mono">
                  {replay.data.event.respondent_role}
                </span>
              </div>
              <pre class="json-pane mono">{JSON.stringify(provenance, null, 2)}</pre>
            </div>
            <details class="trail-details">
              <summary class="mono">
                <span>
                  Pre-Friction Behavior Trail (Module 8 &middot; {replay.data.signals.length} structural
                  events)
                </span>
                <span>Toggle &#9662;</span>
              </summary>
              <div class="trail-events-list">
                {replay.data.signals.length === 0 ? (
                  <div class="trail-event-row mono">No implicit signal around this target.</div>
                ) : (
                  replay.data.signals.map((s, i) => (
                    <div class="trail-event-row mono" key={`${s.occurred_at}-${String(i)}`}>
                      <span>
                        <strong>{offsetStamp(s.occurred_at, replay.data.event.created_at)}</strong> &middot;{' '}
                        {s.kind}
                      </span>
                      <span class="muted-xs">{s.value === null ? '' : `value=${String(s.value)}`}</span>
                    </div>
                  ))
                )}
              </div>
            </details>
          </>
        )}
      </Drawer>
      {loop.subject === null ? null : (
        <LoopModal
          key={loop.key}
          open={loop.open}
          eventId={loop.subject}
          onClose={loop.hide}
          onDone={async (move, note) => {
            loop.hide();
            await refresh();
            if (move === 'resolve') onClose();
            showToast(
              move === 'escalate' ? 'ESCALATED (admin_audit_log)' : 'LOOP CLOSED (admin_audit_log)',
              move === 'escalate'
                ? 'A P1 ticket is open in the Discrepancy Inbox for this feedback event.'
                : `Marked fixed with ${note}.`,
            );
          }}
        />
      )}
      {ev === undefined ? null : (
        <RedactModal
          key={ev.id}
          open={redactOpen}
          eventId={ev.id}
          onClose={() => setRedactOpen(false)}
          onDone={async () => {
            setRedactOpen(false);
            await refresh();
            showToast(
              'COMMENT REDACTED (admin_audit_log)',
              'The comment now reads [REMOVED] everywhere it is shown.',
            );
          }}
        />
      )}
    </>
  );
}

type LoopMove = 'escalate' | 'resolve';

/** docs/11 "Escalate / Mark Fixed →": one confirmed decision, either a P1 escalation or the loop closed with a note CODE. */
function LoopModal({
  open,
  eventId,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly eventId: string;
  readonly onClose: () => void;
  readonly onDone: (move: LoopMove, note: string) => Promise<void>;
}) {
  const [move, setMove] = useState<LoopMove | null>(null);
  const [note, setNote] = useState<string>(LOOP_NOTE_CODES[0]);
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · LOOKING GLASS LOOP"
      title="Escalate / Mark Fixed"
      confirmLabel={move === 'resolve' ? 'Mark fixed →' : 'Escalate →'}
      ready={move !== null}
      run={(key) =>
        move === 'resolve'
          ? api.post(
              apiPath`/api/v1/admin/looking-glass/events/${eventId}/resolve-loop`,
              { note_code: note },
              { idempotencyKey: key },
            )
          : api.post(
              apiPath`/api/v1/admin/looking-glass/events/${eventId}/escalate`,
              {},
              { idempotencyKey: key },
            )
      }
      onDone={() => onDone(move ?? 'escalate', note)}
    >
      <fieldset class="form-field">
        <legend class="mono form-label">DECISION</legend>
        <label>
          <input
            type="radio"
            name="loopMove"
            checked={move === 'escalate'}
            onChange={() => setMove('escalate')}
          />{' '}
          Escalate: open a P1 ticket in the Discrepancy Inbox
        </label>
        <label>
          <input
            type="radio"
            name="loopMove"
            checked={move === 'resolve'}
            onChange={() => setMove('resolve')}
          />{' '}
          Mark fixed: close the loop with a note code (written to admin_audit_log)
        </label>
      </fieldset>
      {move === 'resolve' ? (
        <div class="form-field">
          <label class="mono form-label" for="loopNote">
            NOTE CODE
          </label>
          <select
            id="loopNote"
            class="filter-select"
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
          >
            {LOOP_NOTE_CODES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </ConfirmModal>
  );
}
