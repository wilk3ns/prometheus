import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'preact/hooks';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { ConfirmModal, Field, describedBy, useDialogSubject } from '../../ui/actions';
import { age, daysUntil, int, shortId, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Drawer } from '../../ui/overlays';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, NotMeasured, TableScroll } from '../../ui/states';
import {
  CATEGORY_TEXT,
  NOTE_CODE,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  deadlineCell,
  moveTicket,
  overviewQuery,
  ticketMoves,
  ticketsQuery,
  type PriorityFilter,
  type StatusFilter,
  type Ticket,
  type TicketMove,
} from './data';

const STATUS_FILTERS: readonly StatusFilter[] = ['ACTIVE', ...TICKET_STATUSES];
const PRIORITY_FILTERS: readonly PriorityFilter[] = ['ALL', ...TICKET_PRIORITIES];
const STATUS_LABEL: Readonly<Record<StatusFilter, string>> = {
  ACTIVE: 'Active',
  OPEN: 'Open',
  IN_PROGRESS: 'In progress',
  RESOLVED: 'Resolved',
  DISMISSED: 'Dismissed',
};
const MOVE_LABEL: Readonly<Record<TicketMove, string>> = {
  claim: 'Claim',
  resolve: 'Resolve…',
  dismiss: 'Dismiss…',
};
const STATUS_TONE: Readonly<Record<string, string>> = {
  OPEN: 'crimson',
  IN_PROGRESS: 'amber',
  RESOLVED: 'emerald',
  DISMISSED: 'neutral',
};

const sevClass = (p: string): string => (p === 'P2' ? 'sev-dot sev-dot--p2' : 'sev-dot sev-dot--p1');

/**
 * Module 1 — Command Center & Discrepancy Inbox (docs/08 section 1 and Module 1), designed in the mockup's language (no mockup screen draws
 * it): the filter ribbon, a pulse slab of the server's overview counts, and the deadline-sorted inbox as a Swiss table whose rows open the
 * mockup's 620px drawer. Claim, resolve and dismiss are compare-and-swap transitions on the server; resolve and dismiss carry a note CODE.
 * The families a role sees are the SERVER's scope (a ticket outside them is not listed at all).
 */
export function CommandCenter() {
  const { me, caps } = useMe();
  const [status, setStatus] = useState<StatusFilter>('ACTIVE');
  const [priority, setPriority] = useState<PriorityFilter>('ALL');
  const overview = useQuery(overviewQuery);
  const tickets = useQuery(ticketsQuery(status, priority));
  const [openId, setOpenId] = useState<string | null>(null);
  const move = useDialogSubject<{ readonly ticket: Ticket; readonly move: TicketMove }>();
  const canWork = caps.has('INBOX_WORK');
  const myId = me?.admin_id ?? '';
  const opened = tickets.data?.tickets.find((t) => t.id === openId);

  const o = overview.data;
  const now = new Date();

  return (
    <section
      class="module-view is-active"
      id="viewModule1"
      aria-label="Module 1: Command Center and Discrepancy Inbox"
    >
      <div class="filter-ribbon" role="region" aria-label="Inbox filters">
        <div class="filter-controls">
          <div class="filter-group">
            <span class="filter-label mono" id="m1StatusLabel">
              STATUS
            </span>
            <div class="seg-group" role="group" aria-labelledby="m1StatusLabel">
              {STATUS_FILTERS.map((s) => (
                <button
                  key={s}
                  type="button"
                  class={`seg-btn${s === status ? ' is-active' : ''}`}
                  aria-pressed={s === status}
                  onClick={() => setStatus(s)}
                >
                  {STATUS_LABEL[s]}
                </button>
              ))}
            </div>
          </div>
          <div class="filter-group">
            <span class="filter-label mono" id="m1PriorityLabel">
              PRIORITY
            </span>
            <div class="seg-group" role="group" aria-labelledby="m1PriorityLabel">
              {PRIORITY_FILTERS.map((p) => (
                <button
                  key={p}
                  type="button"
                  class={`seg-btn${p === priority ? ' is-active' : ''}`}
                  aria-pressed={p === priority}
                  onClick={() => setPriority(p)}
                >
                  {p === 'ALL' ? 'All' : p}
                </button>
              ))}
            </div>
          </div>
          <div class="filter-group">
            <span class="filter-label mono">CATEGORY</span>
            <select
              class="filter-select"
              disabled
              title="The ops-api has no category filter yet"
              aria-label="Category (not filterable yet)"
            >
              <option>All categories</option>
            </select>
          </div>
        </div>
        <span class="compliance-stamp mono">
          <span class="status-dot status-dot--emerald" aria-hidden="true" />
          SCOPE BY ROLE &middot; SERVER-SIDE
        </span>
      </div>

      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">MODULE 01 &middot; MANAGE-BY-EXCEPTION &middot; DOCS/08 §1</div>
            <h1 class="module-title">Command Center &amp; Discrepancy Inbox</h1>
          </div>
          <div class="module-head-meta">
            <span class="meta-pill mono">
              OLDEST OPEN &middot; {o === undefined ? '…' : age(o.oldest_open_age_seconds)}
            </span>
            <button
              type="button"
              class="btn-neutral btn-xs"
              onClick={() => void Promise.all([overview.refetch(), tickets.refetch()])}
            >
              Refresh
            </button>
          </div>
        </div>

        <section class="pulse-slab" aria-label="Inbox pulse">
          {overview.isPending ? (
            <Loading what="the inbox counts" />
          ) : overview.isError ? (
            <OpsProblem error={overview.error} onRetry={() => void overview.refetch()} />
          ) : (
            <div class="pulse-grid" data-testid="inbox-pulse">
              {TICKET_PRIORITIES.map((p) => (
                <button
                  key={p}
                  type="button"
                  class={`pulse-cell${priority === p && status === 'ACTIVE' ? ' is-highlighted' : ''}`}
                  aria-pressed={priority === p && status === 'ACTIVE'}
                  title={`Show the active ${p} tickets`}
                  onClick={() => {
                    setStatus('ACTIVE');
                    setPriority(priority === p ? 'ALL' : p);
                  }}
                >
                  <span class="pulse-label mono">OPEN {p}</span>
                  <span class="pulse-val mono">{int(o?.open_by_priority[p])}</span>
                </button>
              ))}
              <button
                type="button"
                class={`pulse-cell${status === 'IN_PROGRESS' ? ' is-highlighted' : ''}`}
                aria-pressed={status === 'IN_PROGRESS'}
                title="Show the claimed tickets"
                onClick={() => {
                  setPriority('ALL');
                  setStatus(status === 'IN_PROGRESS' ? 'ACTIVE' : 'IN_PROGRESS');
                }}
              >
                <span class="pulse-label mono">IN PROGRESS</span>
                <span class="pulse-val mono">{int(o?.in_progress)}</span>
              </button>
              <div class="pulse-cell">
                <span class="pulse-label mono">PAST DEADLINE</span>
                <span class={`pulse-val mono${(o?.past_deadline ?? 0) > 0 ? ' exit-high' : ''}`}>
                  {int(o?.past_deadline)}
                </span>
              </div>
            </div>
          )}
        </section>

        <section class="editorial-slab" aria-labelledby="m1InboxTitle">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">
                DEADLINE-SORTED &middot; PRIORITY, THEN DAYS TO THE OFFICIAL DEADLINE
              </div>
              <h2 class="slab-title" id="m1InboxTitle">
                Discrepancy Inbox
              </h2>
            </div>
            <div class="slab-header-right">
              <span class="meta-pill mono">
                {tickets.data === undefined ? '…' : `${String(tickets.data.tickets.length)} SHOWN`} &middot;{' '}
                {STATUS_LABEL[status].toUpperCase()}
              </span>
            </div>
          </div>
          {tickets.isPending ? (
            <Loading what="the inbox" />
          ) : tickets.isError ? (
            <OpsProblem error={tickets.error} onRetry={() => void tickets.refetch()} />
          ) : tickets.data.tickets.length === 0 ? (
            <Note testId="inbox-empty">
              No {status === 'ACTIVE' ? 'open or claimed' : STATUS_LABEL[status].toLowerCase()} ticket
              {priority === 'ALL' ? '' : ` of priority ${priority}`} in your role&rsquo;s scope.
            </Note>
          ) : (
            <TableScroll label="Discrepancy tickets, most urgent first">
              <table class="swiss-table" data-testid="inbox-table">
                <caption class={styles.srOnly}>Discrepancy tickets, most urgent first</caption>
                <thead>
                  <tr>
                    <th scope="col">PRIORITY</th>
                    <th scope="col">CATEGORY</th>
                    <th scope="col">STATUS</th>
                    <th scope="col">DEADLINE</th>
                    <th scope="col" class="num">
                      AGE
                    </th>
                    <th scope="col">ASSIGNEE</th>
                    <th scope="col">
                      <span class={styles.srOnly}>Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tickets.data.tickets.map((t) => {
                    const d = deadlineCell(daysUntil(t.official_deadline_at, now));
                    return (
                      <tr key={t.id} data-ticket={t.id}>
                        <td class={styles.nowrap}>
                          <span class="triage-meta-left">
                            <span class={sevClass(t.priority)} aria-hidden="true" />
                            <strong class="mono">{t.priority}</strong>
                          </span>
                        </td>
                        <td class="mono">{t.category}</td>
                        <td>
                          <span
                            class={`semantic-pill semantic-pill--${STATUS_TONE[t.status] ?? 'neutral'} mono`}
                          >
                            {t.status}
                          </span>
                        </td>
                        <td>
                          <span class={`semantic-pill semantic-pill--${d.tone} mono`}>{d.text}</span>
                        </td>
                        <td class="num">{age((now.getTime() - Date.parse(t.created_at)) / 1000)}</td>
                        <td class="mono">
                          {t.assignee_admin_id === null
                            ? '—'
                            : t.assignee_admin_id === myId
                              ? 'You'
                              : shortId(t.assignee_admin_id)}
                        </td>
                        <td>
                          <button
                            type="button"
                            class="link-btn mono"
                            aria-label={`Open ticket ${shortId(t.id)} (${t.category})`}
                            onClick={() => setOpenId(t.id)}
                          >
                            Open
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScroll>
          )}
        </section>

        <section class="editorial-slab" aria-labelledby="m1FunnelTitle">
          <div class="slab-header slab-header--compact">
            <div>
              <div class="slab-kicker mono">DOCS/08 MODULE 1 &middot; 8 LIFECYCLE STAGES</div>
              <h2 class="slab-title" id="m1FunnelTitle">
                Live Funnel Pulse Strip
              </h2>
            </div>
          </div>
          <NotMeasured what="Active calls → Matches → Paid → Collecting docs → Awaiting sign-off → Submitted → Decisions" />
        </section>
      </div>

      <Drawer
        open={opened !== undefined}
        onClose={() => setOpenId(null)}
        kicker={
          opened === undefined
            ? 'DISCREPANCY TICKET'
            : `${shortId(opened.id)} · ${opened.priority} · ${opened.status}`
        }
        title={opened?.category ?? 'Discrepancy ticket'}
        footer={
          opened === undefined ? null : (
            <div class="drawer-footer-left">
              {ticketMoves(opened, myId, canWork).map((m) => (
                <button
                  key={m}
                  type="button"
                  class={m === 'claim' ? 'btn-ink btn-xs' : 'btn-neutral btn-xs'}
                  onClick={() => move.show({ ticket: opened, move: m })}
                >
                  {MOVE_LABEL[m]}
                </button>
              ))}
              {canWork ? null : <span class="muted-xs mono">READ-ONLY FOR YOUR ROLE</span>}
            </div>
          )
        }
      >
        {opened === undefined ? null : (
          <TicketDetail ticket={opened} myId={myId} now={now} can360={caps.has('APPLICANT_360_READ')} />
        )}
      </Drawer>

      {move.subject === null ? null : (
        <MoveModal
          key={move.key}
          open={move.open}
          ticket={move.subject.ticket}
          move={move.subject.move}
          onClose={move.hide}
          // the drawer stays on the ticket: a claimed ticket shows its new state; a closed one leaves the active list and the drawer with it
          onMoved={move.hide}
        />
      )}
    </section>
  );
}

function TicketDetail({
  ticket: t,
  myId,
  now,
  can360,
}: {
  readonly ticket: Ticket;
  readonly myId: string;
  readonly now: Date;
  readonly can360: boolean;
}) {
  const d = deadlineCell(daysUntil(t.official_deadline_at, now));
  return (
    <>
      <div class="drawer-kpi-row">
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">PRIORITY</div>
          <div class="drawer-kpi-val mono">{t.priority}</div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">DAYS TO OFFICIAL DEADLINE</div>
          <div
            class={`drawer-kpi-val mono${d.tone === 'crimson' ? ' exit-high' : d.tone === 'amber' ? ' exit-warn' : ''}`}
          >
            {d.text}
          </div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">REPEATS (ROLLED)</div>
          <div class="drawer-kpi-val mono">{int(t.roll_count)}</div>
        </div>
      </div>
      {CATEGORY_TEXT[t.category] === undefined ? null : (
        <p class="slab-hint" data-testid="ticket-what">
          {CATEGORY_TEXT[t.category]}
        </p>
      )}
      <TableScroll label="Ticket facts">
        <table class="swiss-table swiss-table--compact">
          <caption class={styles.srOnly}>Ticket facts</caption>
          <tbody>
            {(
              [
                ['Ticket', t.id],
                ['Status', t.status],
                [
                  'Assignee',
                  t.assignee_admin_id === null
                    ? '—'
                    : t.assignee_admin_id === myId
                      ? `You (${t.assignee_admin_id})`
                      : t.assignee_admin_id,
                ],
                ['Applicant', t.applicant_id ?? '—'],
                ['Application', t.application_id ?? '—'],
                ['Wiki node', t.wiki_node_id ?? '—'],
                ['Official deadline', utc(t.official_deadline_at)],
                ['Created', utc(t.created_at)],
                ['Updated', utc(t.updated_at)],
                ['Resolved', utc(t.resolved_at)],
                ['Resolution note', t.resolution_note ?? '—'],
              ] as const
            ).map(([k, v]) => (
              <tr key={k}>
                <th scope="row">{k}</th>
                <td class={`mono ${styles.wrap}`}>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <div class="vlm-doc-preview">
        <div class="sub-block-head">
          <span class="mono muted-xs">TICKET SUMMARY &middot; IDS, COUNTS, REASON CODES ONLY</span>
        </div>
        <pre class="json-pane mono">{JSON.stringify(t.summary, null, 2)}</pre>
      </div>
      {t.applicant_id !== null && can360 ? (
        <Link
          to="/m3/$applicantId"
          params={{ applicantId: t.applicant_id }}
          className="btn-ink btn-xs"
          data-testid="ticket-360"
        >
          Open Student 360° →
        </Link>
      ) : null}
    </>
  );
}

function MoveModal({
  open,
  ticket,
  move,
  onClose,
  onMoved,
}: {
  readonly open: boolean;
  readonly ticket: Ticket;
  readonly move: TicketMove;
  readonly onClose: () => void;
  readonly onMoved: () => void;
}) {
  const queryClient = useQueryClient();
  const [code, setCode] = useState('');
  const [touched, setTouched] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const needsCode = move !== 'claim';
  const valid = !needsCode || NOTE_CODE.test(code);
  const error =
    needsCode && touched && !valid
      ? 'A note code is 3–64 characters: A–Z, 0–9 and _, starting with a letter.'
      : null;
  const verb = move === 'claim' ? 'Claim' : move === 'resolve' ? 'Resolve' : 'Dismiss';
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker={`AUDIT-LOGGED · DISCREPANCY_${move.toUpperCase()}`}
      title={`${verb} ticket ${shortId(ticket.id)}`}
      confirmLabel={`${verb} ticket →`}
      ready={valid}
      {...(needsCode ? { initialFocus: () => input.current } : {})}
      run={(key) => moveTicket(ticket.id, move, needsCode ? code : null, key)}
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['inbox'] });
        onMoved();
        showToast(
          `TICKET ${r.status} (admin_audit_log)`,
          `${ticket.category} · ${shortId(ticket.id)} is now ${r.status}.`,
        );
      }}
    >
      <p class="slab-hint">
        {move === 'claim'
          ? 'The ticket becomes IN_PROGRESS and is assigned to you; only you can then resolve or dismiss it. The claim is written to admin_audit_log.'
          : `The ticket leaves the active inbox as ${move === 'resolve' ? 'RESOLVED' : 'DISMISSED'} with your note code. The note is a code, never a sentence (it is shown to other staff); the change is written to admin_audit_log.`}
      </p>
      <div class="grad-summary-strip mono">
        <span>{ticket.priority}</span>
        <span>{ticket.category}</span>
        <span>
          {ticket.status} → {move === 'claim' ? 'IN_PROGRESS' : move === 'resolve' ? 'RESOLVED' : 'DISMISSED'}
        </span>
      </div>
      {needsCode ? (
        <Field id="ticketNote" label="NOTE CODE (E.G. DOC_REUPLOADED)" error={error}>
          <input
            ref={input}
            id="ticketNote"
            class={`filter-select ${styles.input}`}
            value={code}
            maxLength={64}
            autoComplete="off"
            spellcheck={false}
            onInput={(e) => setCode(e.currentTarget.value.toUpperCase())}
            onBlur={() => setTouched(true)}
            {...describedBy('ticketNote', error)}
          />
        </Field>
      ) : null}
    </ConfirmModal>
  );
}
