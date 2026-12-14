import { apiPath } from '@prometheus/api-client';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/preact-query';
import { useNavigate } from '@tanstack/react-router';
import { useMemo, useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { freezePayload, isCeremonyAbort, signStepUp } from '../../auth/webauthn';
import { useMe } from '../../caps';
import {
  breakersQuery,
  lookingGlassOverviewQuery,
  replayQuery,
  streamPagesQuery,
  STREAM_FILTERS,
  type BreakerRow,
  type FeedbackEvent,
  type StreamFilter,
} from '../../data';
import { showToast } from '../../toast';
import { AuditModal, Drawer } from '../../ui/overlays';
import { Loading, Note, ProblemNote } from '../../ui/states';
import { STEP_OF_SUBJECT, m7Cell, m7Cohort, m7StreamFilter, m8Highlight } from '../state';
import { stepNum } from '../m8/model';
import { LOOP_NOTE_CODES, heatTone, heatmap, offsetStamp, sharePct, subjectLabel, totals } from './model';

const LG_WINDOW_DAYS = 30;

const STREAM_LABEL: Readonly<Record<StreamFilter, string>> = {
  all: 'All',
  down: 'Negative',
  unresolved: 'Unresolved',
};

function breakerPill(b: BreakerRow): { readonly tone: string; readonly mark: string } {
  const s = b.state ?? b.status;
  if (s === 'GREEN') return { tone: 'emerald', mark: '✓' };
  if (s === 'YELLOW' || s === 'DEGRADED') return { tone: 'amber', mark: '⚑' };
  return { tone: 'crimson', mark: '✕' };
}

/**
 * Module 7 — Experience Looking Glass (docs/08 Module 7, docs/11), PORT of mockup `#viewModule7` on the ops-api: the health strip and the
 * friction heatmap from `GET /looking-glass/overview` (k>=5 unless the role reads FULL), the leading breakers from `GET /breakers`, the
 * triage stream and the replay drawer from `GET /looking-glass/stream` and `/events/:id/replay` (FULL roles only, lock L8), and the loop
 * actions: escalate, close the loop, redact a comment (WebAuthn step-up).
 */
export function LookingGlass() {
  const { caps } = useMe();
  const navigate = useNavigate();
  const overview = useQuery(lookingGlassOverviewQuery(LG_WINDOW_DAYS));
  const breakers = useQuery({ ...breakersQuery, enabled: caps.has('TELEMETRY_READ') });
  const cohort = m7Cohort.value;
  const cell = m7Cell.value;
  const filter = m7StreamFilter.value;
  const canStream = caps.has('LG_FULL_READ');
  const canM8 = caps.has('OBS_CORE_READ');
  const subject = cell?.subject ?? cohort?.subject ?? null;
  const t = useMemo(
    () => (overview.data === undefined ? undefined : totals(overview.data.cells)),
    [overview.data],
  );
  const map = useMemo(
    () => (overview.data === undefined ? undefined : heatmap(overview.data.cells)),
    [overview.data],
  );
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
            <span class="meta-pill mono">
              SCRUBBED-ONLY &middot; {overview.data?.disclosure ?? '…'} &middot; k&ge;
              {overview.data?.k_min ?? 5} &middot; {LG_WINDOW_DAYS}D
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
          {overview.isPending ? (
            <Loading what="the feedback health strip" />
          ) : overview.isError ? (
            <ProblemNote error={overview.error} onRetry={() => void overview.refetch()} />
          ) : (
            <div class="m7-health-grid">
              <HealthCell
                label="FEEDBACK RESPONDENTS"
                value={t?.respondents ?? 0}
                chip={`${String(LG_WINDOW_DAYS)}D`}
                tone="neutral"
              />
              <HealthCell
                label="POSITIVE ANSWERS"
                value={t?.up ?? 0}
                chip={t === undefined || sharePct(t.up, t) === null ? '—' : `${String(sharePct(t.up, t))}%`}
                tone="emerald"
              />
              <HealthCell
                label="NEGATIVE ANSWERS"
                value={t?.down ?? 0}
                chip={
                  t === undefined || sharePct(t.down, t) === null ? '—' : `${String(sharePct(t.down, t))}%`
                }
                tone="crimson"
              />
              <HealthCell
                label="SUPPRESSED CELLS (k<5)"
                value={t?.suppressedCells ?? 0}
                chip={`of ${String(t?.cells ?? 0)}`}
                tone="neutral"
              />
              <div class="pulse-cell m7-cb-cell">
                <div class="pulse-label mono">LEADING CIRCUIT BREAKERS</div>
                <div class="cb-badges-row">
                  {!caps.has('TELEMETRY_READ') ? (
                    <span class="semantic-pill semantic-pill--neutral mono">not in this role</span>
                  ) : breakers.isPending ? (
                    <span class="semantic-pill semantic-pill--neutral mono">loading…</span>
                  ) : breakers.isError ? (
                    <span class="semantic-pill semantic-pill--neutral mono">unavailable</span>
                  ) : breakers.data.breakers.length === 0 ? (
                    <span class="semantic-pill semantic-pill--neutral mono">none evaluated</span>
                  ) : (
                    breakers.data.breakers.map((b) => {
                      const p = breakerPill(b);
                      return (
                        <span key={b.breaker_id} class={`semantic-pill semantic-pill--${p.tone} mono`}>
                          {b.breaker_id} {p.mark}
                        </span>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}
        </section>

        <section class="m7-split-grid" aria-label="Friction Heatmap and Triage Stream">
          <article class="editorial-slab">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">
                  ZONE 02 &middot; AI SUBJECTS &times; SURFACES &middot; NEGATIVE SHARE
                </div>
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
            <p class="slab-hint">
              Click any cell to cross-filter the Triage Queue by that subject and surface. Click again to
              clear.
            </p>
            {map === undefined ? (
              overview.isError ? null : (
                <Loading what="the heatmap" />
              )
            ) : map.subjects.length === 0 ? (
              <Note>No feedback answered in the last {LG_WINDOW_DAYS} days.</Note>
            ) : (
              <div class="heatmap-scroll">
                <table class="heatmap-table" id="m7HeatmapTable">
                  <thead>
                    <tr>
                      <th>AI Subject</th>
                      {map.surfaces.map((s) => (
                        <th key={s}>{s}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {map.subjects.map((sub) => (
                      <tr key={sub}>
                        <td class="heatmap-stage-cell">{subjectLabel(sub)}</td>
                        {map.surfaces.map((surface) => {
                          const c = map.cell(sub, surface);
                          if (c === undefined)
                            return (
                              <td key={surface} class="muted-xs">
                                —
                              </td>
                            );
                          const selected = cell !== null && cell.subject === sub && cell.surface === surface;
                          const label = `${subjectLabel(sub)} × ${surface}`;
                          return (
                            <td key={surface}>
                              <button
                                type="button"
                                class={`hm-cell-btn${c.negativePct === null ? '' : heatTone(c.negativePct)}${selected ? ' is-selected' : ''}`}
                                aria-pressed={selected}
                                aria-label={`${label}: ${c.negativePct === null ? 'suppressed (k<5)' : `${c.negativePct.toFixed(1)}% negative`}`}
                                onClick={() => {
                                  m7Cell.value = selected ? null : { subject: sub, surface, label };
                                }}
                              >
                                {c.negativePct === null ? 'k<5' : `${c.negativePct.toFixed(1)}%`}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {cell === null ? null : (
              <div class="heatmap-active-bar" id="heatmapActiveBar">
                <span class="mono" id="heatmapActiveLabel">
                  Active Heatmap Filter: {cell.label}
                </span>
                <button
                  type="button"
                  class="link-btn mono"
                  id="clearHeatmapFilterBtn"
                  onClick={() => {
                    m7Cell.value = null;
                  }}
                >
                  Clear cell filter &times;
                </button>
              </div>
            )}
          </article>

          <article class="editorial-slab m7-stream-slab">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">ZONE 03 &middot; LIVE FEEDBACK STREAM (FULL ROLES)</div>
                <h2 class="slab-title">Triage Queue</h2>
              </div>
              {canStream ? (
                <div
                  class="seg-group seg-group--xs"
                  id="m7StreamFilter"
                  role="group"
                  aria-label="Stream filter"
                >
                  {STREAM_FILTERS.map((f) => (
                    <button
                      key={f}
                      type="button"
                      class={`seg-btn${filter === f ? ' is-active' : ''}`}
                      aria-pressed={filter === f}
                      onClick={() => {
                        m7StreamFilter.value = f;
                      }}
                    >
                      {STREAM_LABEL[f]}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            {canStream ? (
              <TriageStream
                filter={filter}
                subject={subject}
                surface={cell?.surface ?? null}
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
                Looking Glass access only (lock L8). The aggregates on this page are k&ge;5.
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

function HealthCell({
  label,
  value,
  chip,
  tone,
}: {
  readonly label: string;
  readonly value: number;
  readonly chip: string;
  readonly tone: 'emerald' | 'crimson' | 'neutral';
}) {
  return (
    <div class="pulse-cell">
      <div class="pulse-label mono">{label}</div>
      <div class="pulse-val-row">
        <span class="pulse-val mono">{new Intl.NumberFormat('en-US').format(value)}</span>
        <span class={`delta-chip delta-chip--${tone} mono`}>{chip}</span>
      </div>
    </div>
  );
}

function TriageStream({
  filter,
  subject,
  surface,
  canM8,
  onReplay,
  onFunnel,
}: {
  readonly filter: StreamFilter;
  readonly subject: string | null;
  readonly surface: string | null;
  readonly canM8: boolean;
  readonly onReplay: (id: string) => void;
  readonly onFunnel: (step: number) => void;
}) {
  const stream = useInfiniteQuery(streamPagesQuery(filter, subject));
  if (stream.isPending) return <Loading what="the feedback stream" />;
  if (stream.isError) return <ProblemNote error={stream.error} onRetry={() => void stream.refetch()} />;
  const all = stream.data.pages.flatMap((p) => p.events);
  const shown = surface === null ? all : all.filter((e) => e.surface_code === surface);
  return (
    <>
      <div class="triage-count-line mono" id="m7StreamCount" aria-live="polite">
        Showing {shown.length} of {all.length} loaded items
      </div>
      <div class="triage-list" id="m7TriageList">
        {shown.length === 0 ? (
          <div class="triage-empty">
            No feedback event matches the current cell/cohort filter. Clear a filter to see more.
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
  const dot = resolved ? 'resolved' : event.sentiment === 'DOWN' ? 'p1' : 'p2';
  const step = STEP_OF_SUBJECT[event.subject_type];
  return (
    <article class={`triage-card${resolved ? ' triage-card--resolved' : ''}`}>
      <div class="triage-card-head">
        <div class="triage-meta-left">
          <span class={`sev-dot sev-dot--${dot}`} aria-hidden="true" />
          {resolved ? (
            <span class="semantic-pill semantic-pill--emerald mono">RESOLVED ✓</span>
          ) : (
            <span
              class={`semantic-pill semantic-pill--${event.sentiment === 'DOWN' ? 'crimson' : event.sentiment === 'NEUTRAL' ? 'amber' : 'emerald'} mono`}
            >
              {event.sentiment === 'DOWN'
                ? 'NEGATIVE'
                : event.sentiment === 'NEUTRAL'
                  ? 'NEUTRAL'
                  : 'POSITIVE'}
            </span>
          )}
          <span class="semantic-pill semantic-pill--neutral mono">
            {event.subject_type} &middot; {event.surface_code}
          </span>
        </div>
        <span class="mono muted-xs">{event.created_at.slice(0, 16).replace('T', ' ')}</span>
      </div>
      <h3 class="triage-title">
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
  const [note, setNote] = useState<string>(LOOP_NOTE_CODES[0]);
  const [redactOpen, setRedactOpen] = useState(false);
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['looking-glass'] });
  };
  const escalate = useMutation({
    mutationFn: (id: string) => api.post(apiPath`/api/v1/admin/looking-glass/events/${id}/escalate`, {}),
    onSuccess: async () => {
      await refresh();
      showToast(
        'ESCALATED (admin_audit_log)',
        'A P1 ticket is open in the Discrepancy Inbox for this feedback event.',
      );
    },
  });
  const resolve = useMutation({
    mutationFn: (id: string) =>
      api.post(apiPath`/api/v1/admin/looking-glass/events/${id}/resolve-loop`, { note_code: note }),
    onSuccess: async () => {
      await refresh();
      onClose();
      showToast('LOOP CLOSED (admin_audit_log)', `Marked fixed with ${note}.`);
    },
  });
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
            : `${ev.id.slice(0, 8)} · ${ev.subject_type} · ${ev.surface_code}`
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
                {canRedact && redactable ? (
                  <button type="button" class="btn-neutral btn-xs" onClick={() => setRedactOpen(true)}>
                    Redact Comment…
                  </button>
                ) : null}
                {canLoop && !resolved ? (
                  <button
                    type="button"
                    class="btn-neutral btn-xs"
                    disabled={escalate.isPending}
                    onClick={() => escalate.mutate(ev.id)}
                  >
                    {escalate.isPending ? 'Escalating…' : 'Escalate (P1)'}
                  </button>
                ) : null}
              </div>
              {resolved ? (
                <span class="semantic-pill semantic-pill--emerald mono">RESOLVED &middot; LOOP CLOSED ✓</span>
              ) : canLoop ? (
                <div class="drawer-footer-left">
                  <label class="mono muted-xs" for="loopNote">
                    NOTE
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
                  <button
                    type="button"
                    class="btn-ember"
                    data-cta="primary"
                    disabled={resolve.isPending}
                    onClick={() => resolve.mutate(ev.id)}
                  >
                    {resolve.isPending ? 'Closing…' : 'Mark Fixed →'}
                  </button>
                </div>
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
                <span>Pre-Friction Behavior Trail ({replay.data.signals.length} structural events)</span>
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
            {escalate.isError ? <ProblemNote error={escalate.error} /> : null}
            {resolve.isError ? <ProblemNote error={resolve.error} /> : null}
          </>
        )}
      </Drawer>
      {ev === undefined ? null : (
        <RedactModal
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

/**
 * The `FEEDBACK_COMMENT_REDACT` step-up (designed in the audit-modal language): the operator types the reason, reviews the exact payload
 * that will be signed (every key rendered, plus its SHA-256), and signs it with the passkey. The same frozen object is shown, hashed, sent
 * to `/step-up/options` and to the route (ADR-S-T7-14).
 */
function RedactModal({
  open,
  eventId,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly eventId: string;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState('');
  const [frozen, setFrozen] = useState<{
    payload: { event_id: string; reason: string };
    sha256: string;
  } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [aborted, setAborted] = useState(false);
  const sign = useMutation({
    mutationFn: async (payload: { readonly event_id: string; readonly reason: string }) => {
      const envelope = await signStepUp('FEEDBACK_COMMENT_REDACT', payload);
      return api.post(apiPath`/api/v1/admin/looking-glass/events/${eventId}/redact-comment`, envelope);
    },
    onSuccess: async () => {
      setFrozen(null);
      setReason('');
      await onDone();
    },
    onError: (e) => {
      if (isCeremonyAbort(e)) setAborted(true);
      else setError(e);
    },
  });
  const review = async () => {
    setError(null);
    setAborted(false);
    if (reason.trim().length < 3) {
      setError('short');
      return;
    }
    const f = await freezePayload({ event_id: eventId, reason: reason.trim() });
    setFrozen({ payload: { event_id: f.payload.event_id, reason: f.payload.reason }, sha256: f.sha256 });
  };
  return (
    <AuditModal
      open={open}
      onClose={() => {
        setFrozen(null);
        onClose();
      }}
      kicker="STEP-UP · WEBAUTHN · FEEDBACK_COMMENT_REDACT"
      title="Redact this feedback comment"
      initialFocus={() => reasonRef.current}
      footer={
        <>
          <button
            type="button"
            class="btn-neutral"
            onClick={() => (frozen === null ? onClose() : setFrozen(null))}
          >
            {frozen === null ? 'Cancel' : 'Edit reason'}
          </button>
          {frozen === null ? (
            <button type="button" class="btn-ink" onClick={() => void review()}>
              Review payload →
            </button>
          ) : (
            <button
              type="button"
              class="btn-ember"
              data-cta="primary"
              disabled={sign.isPending}
              onClick={() => sign.mutate(frozen.payload)}
            >
              {sign.isPending ? 'Waiting for passkey…' : 'Sign with passkey & redact →'}
            </button>
          )}
        </>
      }
    >
      {frozen === null ? (
        <div class="form-field">
          <label for="redactReason" class="mono form-label">
            MANDATORY AUDIT REASON (MIN 3 CHARS)
          </label>
          <textarea
            ref={reasonRef}
            id="redactReason"
            class="filter-select"
            rows={3}
            maxLength={500}
            value={reason}
            onInput={(e) => setReason(e.currentTarget.value)}
            aria-describedby={error === 'short' ? 'redactError' : undefined}
          />
          {error === 'short' ? (
            <div class="form-error mono" id="redactError" role="alert">
              Please enter at least 3 characters of audit reason.
            </div>
          ) : null}
        </div>
      ) : (
        <>
          <div class="grad-summary-strip mono">
            <span>ACTION: FEEDBACK_COMMENT_REDACT</span>
            <span>SHA-256: {frozen.sha256.slice(0, 16)}…</span>
          </div>
          <div class="locked-surfaces-box">
            <div class="locked-box-head mono">
              <span>THE EXACT PAYLOAD YOUR PASSKEY SIGNS</span>
            </div>
            <ul class="locked-surfaces-list" data-testid="signed-payload">
              <li>
                event_id: <span class="mono">{frozen.payload.event_id}</span>
              </li>
              <li>reason: {frozen.payload.reason}</li>
            </ul>
          </div>
        </>
      )}
      {aborted ? (
        <div class="form-error mono" role="alert">
          The passkey check was cancelled or timed out. Nothing was changed.
        </div>
      ) : error !== null && error !== 'short' ? (
        <ProblemNote error={error} />
      ) : null}
    </AuditModal>
  );
}
