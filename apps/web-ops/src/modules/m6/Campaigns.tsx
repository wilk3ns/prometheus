import { apiPath, ApiProblemError } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import {
  ConfirmModal,
  describedBy,
  Field,
  StepUpModal,
  useDialogSubject,
  visibleText,
} from '../../ui/actions';
import { int, newId, shortId, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import {
  CAMPAIGN_CATALOG,
  CAMPAIGN_CODE_SHAPE,
  CAMPAIGN_LABELS,
  CAMPAIGN_REASONS,
  CAMPAIGN_VIOLATION_TEXT,
  CAMPAIGN_WARNING_TEXT,
  campaignMessage,
  CAMPAIGNS_KEY,
  campaignsQuery,
  SEAT_CAP_MAX,
  validateCampaignQuery,
  type AdminCampaign,
  type CampaignLabelKey,
  type CampaignPhase,
  type CampaignReasonCode,
  type CampaignValidateInput,
  type CampaignValidation,
} from './campaigns-data';
import { instantOfUtcInput, pctOfBps, signedInstant } from './pricing-data';

/** How long the form waits after the last keystroke before it asks the server to validate. */
const VALIDATE_DEBOUNCE_MS = 400;
const NOT_MEASURED = 'not measured';

const PHASE: Readonly<Record<CampaignPhase, { readonly label: string; readonly tone: string }>> = {
  PENDING_APPROVAL: { label: 'PROPOSED', tone: 'cobalt' },
  UPCOMING: { label: 'SCHEDULED', tone: 'amber' },
  ACTIVE: { label: 'RUNNING', tone: 'emerald' },
  ENDED: { label: 'ENDED', tone: 'neutral' },
  CLOSED: { label: 'CLOSED', tone: 'neutral' },
};

const who = (id: string | null, me: string): string =>
  id === null ? 'SEED' : id === me ? 'You' : shortId(id);
/** A count the answer does not carry is said to be missing, never shown as zero. */
const measured = (n: number | null | undefined): string => (n == null ? NOT_MEASURED : int(n));
const capOf = (cap: number | null | undefined): string => (cap === null ? 'no seat cap' : measured(cap));
const seatsOf = (c: AdminCampaign): string => `${measured(c.seats_taken)} / ${capOf(c.seat_cap)}`;
const endOf = (c: Pick<AdminCampaign, 'ends_at'>): string =>
  c.ends_at === null ? 'No end date' : utc(c.ends_at);

type Decision = 'approve' | 'reject' | 'cancel' | 'end' | 'withdraw';
interface ModalProps {
  readonly open: boolean;
  readonly campaign: AdminCampaign;
  readonly onClose: () => void;
}

/** After any refusal that says the shown row is out of date, the list is read again behind the open dialog. */
function useCampaignWrite() {
  const queryClient = useQueryClient();
  const refresh = () => queryClient.invalidateQueries({ queryKey: CAMPAIGNS_KEY });
  const write = async <T,>(send: () => Promise<T>): Promise<T> => {
    try {
      return await send();
    } catch (error) {
      if (error instanceof ApiProblemError && [404, 409].includes(error.problem.status)) void refresh();
      throw error;
    }
  };
  return { refresh, write };
}

/**
 * Campaigns (ENG-T8 ADR-S-T8-10): the one running now with its private seat count, the scheduled and proposed ones, a proposal form checked
 * by the server as the operator types, and the history. Finance and SUPER_ADMIN propose and withdraw their own; approve, reject, cancel and
 * end are SUPER_ADMIN step-ups over the stored terms. Timing, overlap and margin rules are the server's; its refusals are rendered.
 */
export function Campaigns() {
  const { me, caps } = useMe();
  const myId = me?.admin_id ?? '';
  const list = useQuery(campaignsQuery);
  const decide = useDialogSubject<{ readonly campaign: AdminCampaign; readonly kind: Decision }>();
  const canPropose = caps.has('CAMPAIGN_PROPOSE');
  const canApprove = caps.has('CAMPAIGN_APPROVE');
  const all = list.data?.campaigns ?? [];
  const running = all.filter((c) => c.phase === 'ACTIVE');
  const queue = all.filter((c) => c.phase === 'UPCOMING' || c.phase === 'PENDING_APPROVAL');
  const past = all.filter((c) => c.phase === 'ENDED' || c.phase === 'CLOSED');

  const act = (campaign: AdminCampaign, kind: Decision, label: string, ink = false) => (
    <button
      type="button"
      class={`${ink ? 'btn-ink' : 'btn-neutral'} btn-xs`}
      aria-label={`${label} ${campaign.code}`}
      onClick={() => decide.show({ campaign, kind })}
    >
      {label}
    </button>
  );

  if (list.isPending) return <Loading what="the campaigns" />;
  // a failed re-read keeps the last list (and an open dialog) on screen
  if (list.data === undefined) return <OpsProblem error={list.error} onRetry={() => void list.refetch()} />;
  return (
    <>
      <section class="editorial-slab" aria-labelledby="m6CampaignNowTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">RUNNING NOW &middot; INITIAL ORDERS ONLY</div>
            <h2 class="slab-title" id="m6CampaignNowTitle">
              Current Campaign
            </h2>
          </div>
          <div class="slab-header-right">
            <span class="meta-pill mono">
              {canApprove ? 'SUPER_ADMIN DECIDES' : canPropose ? 'YOU MAY PROPOSE' : 'READ-ONLY'}
            </span>
          </div>
        </div>
        {running.length === 0 ? (
          <Note testId="campaign-none">No campaign is running. Orders use the ordinary prices.</Note>
        ) : (
          running.map((c) => (
            <div key={c.id} data-testid="campaign-current" data-campaign={c.id}>
              <div class={styles.kpis}>
                <Kpi label="CODE">{c.code}</Kpi>
                <Kpi label="DISCOUNT">{measured(c.percent)}%</Kpi>
                <Kpi label="SEATS TAKEN / CAP">{seatsOf(c)}</Kpi>
                <Kpi label="ENDS">{endOf(c)}</Kpi>
              </div>
              <div class={styles.between}>
                <p class="slab-hint">
                  Running since {utc(c.starts_at)} ({c.reason_code}). It replaces the bundle discount and
                  takes no promo code. Seat numbers are for the back-office only.
                </p>
                {caps.has('CAMPAIGN_END') ? act(c, 'end', 'End now…') : null}
              </div>
            </div>
          ))
        )}
      </section>

      <section class="editorial-slab" aria-labelledby="m6CampaignQueueTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">PROPOSED &rarr; APPROVED (STEP-UP) &rarr; SCHEDULED</div>
            <h2 class="slab-title" id="m6CampaignQueueTitle">
              Scheduled &amp; Proposed Campaigns
            </h2>
          </div>
        </div>
        <p class="slab-hint">
          Only a SUPER_ADMIN decides, with a passkey. Another person&rsquo;s proposal is approved at least 5
          minutes before it starts, your own at least 24 hours before. A scheduled campaign can be cancelled
          until 60 seconds before it starts; after that it can only be ended.
        </p>
        {queue.length === 0 ? (
          <Note testId="campaign-queue-empty">No campaign is proposed or scheduled.</Note>
        ) : (
          <TableScroll label="Scheduled and proposed campaigns">
            <table class="swiss-table" data-testid="campaign-queue">
              <caption class={styles.srOnly}>Scheduled and proposed campaigns</caption>
              <thead>
                <tr>
                  <th scope="col">STATUS</th>
                  <th scope="col">CODE</th>
                  <th scope="col">DISCOUNT</th>
                  <th scope="col">WINDOW</th>
                  <th scope="col">SEAT CAP</th>
                  <th scope="col">PROPOSER</th>
                  <th scope="col">
                    <span class={styles.srOnly}>Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {queue.map((c) => (
                  <tr key={c.id} data-campaign={c.id}>
                    <td>
                      <PhasePill campaign={c} />
                    </td>
                    <td class="mono">
                      {c.code}
                      <span class="hook-sub">
                        {c.label_key} &middot; {c.reason_code}
                      </span>
                    </td>
                    <td class="mono">
                      {measured(c.percent)}%
                      {c.warnings.map((w) => (
                        <span key={w} class="hook-sub">
                          {CAMPAIGN_WARNING_TEXT[w]}
                        </span>
                      ))}
                    </td>
                    <td class="mono">
                      {utc(c.starts_at)}
                      <span class="hook-sub">to {endOf(c)}</span>
                    </td>
                    <td class="mono">{capOf(c.seat_cap)}</td>
                    <td class="mono">{who(c.proposed_by_admin_id, myId)}</td>
                    <td>
                      <div class={styles.actions}>
                        {c.phase === 'PENDING_APPROVAL' ? (
                          <>
                            {canApprove ? act(c, 'approve', 'Approve…', true) : null}
                            {caps.has('CAMPAIGN_REJECT') ? act(c, 'reject', 'Reject…') : null}
                            {caps.has('CAMPAIGN_WITHDRAW') && c.proposed_by_admin_id === myId
                              ? act(c, 'withdraw', 'Withdraw…')
                              : null}
                          </>
                        ) : caps.has('CAMPAIGN_CANCEL') ? (
                          act(c, 'cancel', 'Cancel…')
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </section>

      {canPropose ? <ProposalForm /> : null}

      <section class="editorial-slab" aria-labelledby="m6CampaignHistoryTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">ENDED, CANCELLED, REJECTED, WITHDRAWN</div>
            <h2 class="slab-title" id="m6CampaignHistoryTitle">
              Campaign History
            </h2>
          </div>
        </div>
        {past.length === 0 ? (
          <Note testId="campaign-history-empty">No campaign has ended or been closed yet.</Note>
        ) : (
          <TableScroll label="Campaign history">
            <table class="swiss-table swiss-table--compact" data-testid="campaign-history">
              <caption class={styles.srOnly}>Campaign history</caption>
              <thead>
                <tr>
                  <th scope="col">STATUS</th>
                  <th scope="col">CODE</th>
                  <th scope="col">DISCOUNT</th>
                  <th scope="col">WINDOW</th>
                  <th scope="col">SEATS TAKEN / CAP</th>
                  <th scope="col">PROPOSED</th>
                  <th scope="col">DECIDED</th>
                </tr>
              </thead>
              <tbody>
                {past.map((c) => (
                  <tr key={c.id} data-campaign={c.id}>
                    <td>
                      <PhasePill campaign={c} />
                    </td>
                    <td class="mono">{c.code}</td>
                    <td class="mono">{measured(c.percent)}%</td>
                    <td class="mono">
                      {utc(c.starts_at)}
                      <span class="hook-sub">
                        planned end: {c.ends_at === null ? 'none' : utc(c.ends_at)}
                      </span>
                      {/* the answer carries no instant for an "End now": the audit log has it */}
                      {c.status === 'ENDED' ? (
                        <span class="hook-sub">stopped by a SUPER_ADMIN (time: Audit Log)</span>
                      ) : null}
                    </td>
                    <td class="mono">{seatsOf(c)}</td>
                    <td class="mono">
                      {who(c.proposed_by_admin_id, myId)} &middot; {utc(c.proposed_at)}
                    </td>
                    <td class="mono">
                      {c.decided_at === null
                        ? '—'
                        : `${who(c.decided_by_admin_id, myId)} · ${utc(c.decided_at)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </section>

      {decide.subject === null
        ? null
        : (() => {
            const Modal = MODALS[decide.subject.kind];
            return (
              <Modal
                key={decide.key}
                open={decide.open}
                campaign={decide.subject.campaign}
                onClose={decide.hide}
              />
            );
          })()}
    </>
  );
}

const Kpi = ({ label, children }: { readonly label: string; readonly children: ComponentChildren }) => (
  <div class="drawer-kpi-box">
    <div class="drawer-kpi-label mono">{label}</div>
    <div class="drawer-kpi-val mono">{children}</div>
  </div>
);

/** A closed proposal says how it was closed (withdrawn, rejected, cancelled). */
function PhasePill({ campaign: c }: { readonly campaign: AdminCampaign }) {
  const phase = PHASE[c.phase];
  return (
    <span class={`semantic-pill semantic-pill--${c.status === 'REJECTED' ? 'crimson' : phase.tone} mono`}>
      {c.phase === 'CLOSED' ? c.status : phase.label}
    </span>
  );
}

function ValidationPanel({ v }: { readonly v: CampaignValidation }) {
  const m = v.worst_margin;
  return (
    <div data-testid="campaign-validation">
      {m === null ? (
        <p class="slab-hint" data-testid="campaign-margin">
          Worst margin: {NOT_MEASURED} (the proof does not run for these terms).
        </p>
      ) : (
        <div
          class={`cohort-note-bar${m.bps < m.floor_bps ? ' exit-high' : ''}`}
          data-testid="campaign-margin"
        >
          <span>
            Worst margin <strong class="mono">{pctOfBps(m.bps)}</strong> vs floor{' '}
            <span class="mono">{pctOfBps(m.floor_bps)}</span> &middot; basket{' '}
            <span class="mono">{m.basket.join('+')}</span> &middot; {m.scenario}
          </span>
        </div>
      )}
      {v.warnings.length === 0 ? null : (
        <ul class={styles.warnings} data-testid="campaign-warnings">
          {v.warnings.map((w) => (
            <li key={w}>Note: {CAMPAIGN_WARNING_TEXT[w]}</li>
          ))}
        </ul>
      )}
      {v.violations.length === 0 ? (
        <div class="locked-box-head mono" data-testid="campaign-ok">
          &#10003; NO RULE BROKEN &middot; READY TO PROPOSE
        </div>
      ) : (
        <div role="alert" data-testid="campaign-violations">
          <ul class="form-error mono">
            {v.violations.map((code) => (
              <li key={code}>
                {code}: {CAMPAIGN_VIOLATION_TEXT[code]}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

interface Proposal {
  readonly terms: CampaignValidateInput;
  readonly code: string;
  readonly label: CampaignLabelKey;
  readonly reason: CampaignReasonCode;
}

function ProposalForm() {
  const dialog = useDialogSubject<Proposal>();
  const [code, setCode] = useState('');
  const [label, setLabel] = useState<CampaignLabelKey | ''>('');
  const [reason, setReason] = useState<CampaignReasonCode | ''>('');
  const [percent, setPercent] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [cap, setCap] = useState('');

  const codeError =
    code === '' || CAMPAIGN_CODE_SHAPE.test(code)
      ? null
      : '3 to 32 capital letters, digits or _, starting with a letter.';
  const percentError = percent === '' || /^\d{1,3}$/.test(percent) ? null : 'A whole number.';
  const capError =
    cap === '' || (/^\d{1,6}$/.test(cap) && Number(cap) >= 1 && Number(cap) <= SEAT_CAP_MAX)
      ? null
      : `A whole number from 1 to ${int(SEAT_CAP_MAX)}, or empty for no cap.`;

  const terms = useMemo((): CampaignValidateInput | null => {
    const startsAt = instantOfUtcInput(start);
    const endsAt = end === '' ? null : instantOfUtcInput(end);
    if (percent === '' || percentError !== null || capError !== null || startsAt === null) return null;
    if (end !== '' && endsAt === null) return null;
    return {
      catalog: CAMPAIGN_CATALOG,
      percent: Number(percent),
      starts_at: startsAt,
      ends_at: endsAt,
      seat_cap: cap === '' ? null : Number(cap),
    };
  }, [percent, percentError, start, end, cap, capError]);
  const [asked, setAsked] = useState<CampaignValidateInput | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(terms), VALIDATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [terms]);
  const validation = useQuery(validateCampaignQuery(asked));
  const current = terms !== null && JSON.stringify(asked) === JSON.stringify(terms);
  const proposal: Proposal | null =
    current &&
    validation.data?.violations.length === 0 &&
    code !== '' &&
    codeError === null &&
    label !== '' &&
    reason !== ''
      ? { terms, code, label, reason }
      : null;

  const text = (
    id: string,
    name: string,
    value: string,
    set: (v: string) => void,
    error: string | null = null,
    numeric = false,
  ) => (
    <Field id={id} label={name} error={error}>
      <input
        id={id}
        class={`filter-select ${styles.input}`}
        autoComplete="off"
        {...(numeric ? { inputMode: 'numeric' as const } : {})}
        value={value}
        onInput={(e) => set(e.currentTarget.value)}
        {...describedBy(id, error)}
      />
    </Field>
  );
  const instant = (id: string, name: string, value: string, set: (v: string) => void) => (
    <Field id={id} label={name}>
      <input
        id={id}
        type="datetime-local"
        class={`filter-select ${styles.input}`}
        value={value}
        onInput={(e) => set(e.currentTarget.value)}
      />
    </Field>
  );
  return (
    <section class="editorial-slab" aria-labelledby="m6CampaignProposeTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">OPTION C &middot; VALIDATED BY THE SERVER AS YOU TYPE</div>
          <h2 class="slab-title" id="m6CampaignProposeTitle">
            Propose a Campaign
          </h2>
        </div>
      </div>
      <div class={styles.form}>
        {text('campaignCode', 'CODE (E.G. SPRING_SALE)', code, (v) => setCode(v.toUpperCase()), codeError)}
        <Field id="campaignLabel" label="LABEL (COPY KEY)">
          <select
            id="campaignLabel"
            class="filter-select"
            value={label}
            aria-describedby={label === 'campaign.sale' ? 'campaignLabelNote' : undefined}
            onChange={(e) => setLabel(e.currentTarget.value as CampaignLabelKey | '')}
          >
            <option value="">Choose a label…</option>
            {CAMPAIGN_LABELS.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
          {label === 'campaign.sale' ? (
            <p class="slab-hint" id="campaignLabelNote">
              The server refuses this label until its approved texts are imported in az, ru and en.
            </p>
          ) : null}
        </Field>
        {text('campaignPercent', 'DISCOUNT (WHOLE %)', percent, setPercent, percentError, true)}
        {text('campaignCap', 'SEAT CAP (EMPTY = NONE)', cap, setCap, capError, true)}
        {instant('campaignStart', 'STARTS AT (UTC)', start, setStart)}
        {instant('campaignEnd', 'ENDS AT (UTC, EMPTY = NO END)', end, setEnd)}
        <Field id="campaignReason" label="REASON CODE">
          <select
            id="campaignReason"
            class="filter-select"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value as CampaignReasonCode | '')}
          >
            <option value="">Choose a reason…</option>
            {CAMPAIGN_REASONS.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div aria-live="polite" class={styles.serverCheck}>
        {terms === null ? (
          <Note>Type the discount and the start (UTC) to see the server&rsquo;s check.</Note>
        ) : !current || validation.isPending || validation.isFetching ? (
          <Loading what="the server's check" />
        ) : validation.isError ? (
          <OpsProblem error={validation.error} explain={campaignMessage} />
        ) : (
          <ValidationPanel v={validation.data} />
        )}
      </div>
      <div class={styles.actions}>
        <button
          type="button"
          class="btn-ink"
          disabled={proposal === null}
          onClick={() => {
            if (proposal !== null) dialog.show(proposal);
          }}
        >
          Propose campaign…
        </button>
      </div>
      {dialog.subject === null ? null : (
        <ProposeModal
          key={dialog.key}
          open={dialog.open}
          proposal={dialog.subject}
          onClose={dialog.hide}
          onProposed={() => setCode('')}
        />
      )}
    </section>
  );
}

function ProposeModal({
  open,
  proposal: { terms, code, label, reason },
  onClose,
  onProposed,
}: {
  readonly open: boolean;
  readonly proposal: Proposal;
  readonly onClose: () => void;
  /** A campaign code is used once: the form gives it up. */
  readonly onProposed: () => void;
}) {
  const { refresh, write } = useCampaignWrite();
  // chosen here: the route's idempotency key and the id the approver later signs
  const [id] = useState(newId);
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · CAMPAIGN_PROPOSE"
      title="Propose this campaign"
      confirmLabel="Propose →"
      explain={(error) => campaignMessage(error, label)}
      run={(key) =>
        write(() =>
          api.post<{ id: string; status: 'PROPOSED'; created: boolean }>(
            apiPath`/api/v1/admin/pricing/campaigns/proposals`,
            { ...terms, id, code, label_key: label, reason_code: reason },
            { idempotencyKey: key },
          ),
        )
      }
      onDone={async () => {
        await refresh();
        onProposed();
        onClose();
        showToast('CAMPAIGN PROPOSED (admin_audit_log)', 'It waits for a SUPER_ADMIN’s approval.');
      }}
    >
      <p class="slab-hint">
        Nothing changes for customers until a SUPER_ADMIN approves it with a passkey. The server re-checks
        every rule now.
      </p>
      <div class="grad-summary-strip mono">
        <span>{code}</span>
        <span>{label}</span>
        <span>{terms.percent}%</span>
        <span>STARTS {utc(terms.starts_at)}</span>
        <span>ENDS {terms.ends_at === null ? 'NO END DATE' : utc(terms.ends_at)}</span>
        <span>{terms.seat_cap === null ? 'NO SEAT CAP' : `${int(terms.seat_cap)} SEATS`}</span>
        <span>{reason}</span>
        <span>ID {shortId(id)}</span>
      </div>
    </ConfirmModal>
  );
}

function WithdrawModal({ open, campaign: c, onClose }: ModalProps) {
  const { refresh, write } = useCampaignWrite();
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · CAMPAIGN_WITHDRAW"
      title={`Withdraw proposal ${c.code}`}
      confirmLabel="Withdraw →"
      explain={campaignMessage}
      run={(key) =>
        write(() =>
          api.post<{ id: string; status: 'WITHDRAWN' }>(
            apiPath`/api/v1/admin/pricing/campaigns/${c.id}/withdraw`,
            {},
            { idempotencyKey: key },
          ),
        )
      }
      onDone={async () => {
        await refresh();
        onClose();
        showToast('CAMPAIGN WITHDRAWN (admin_audit_log)', 'Nothing changed for customers.');
      }}
    >
      <p class="slab-hint">
        Your proposal ({c.percent}%, starting {utc(c.starts_at)}) is closed for good; a new campaign needs a
        new proposal.
      </p>
    </ConfirmModal>
  );
}

const signedId = (v: string) => <span class="mono">{visibleText(v)}</span>;

function ApproveModal({ open, campaign: c, onClose }: ModalProps) {
  const { refresh, write } = useCampaignWrite();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="CAMPAIGN_APPROVE"
      title={`Approve campaign ${c.code}`}
      verb="approve →"
      explain={campaignMessage}
      build={() => ({
        id: c.id,
        code: c.code,
        percent: c.percent,
        starts_at: signedInstant(c.starts_at),
        ends_at: c.ends_at === null ? null : signedInstant(c.ends_at),
        seat_cap: c.seat_cap,
      })}
      effect={(p) => (
        <>
          From {utc(p.starts_at)} new quotes for a first order take {p.percent}% off the list in force,
          instead of the bundle discount. The database recomputes this payload from the stored proposal; the
          approval is written to admin_audit_log.
          {c.warnings.map((w) => (
            <span key={w} class="hook-sub" data-testid="approve-warning">
              Note: {CAMPAIGN_WARNING_TEXT[w]}
            </span>
          ))}
        </>
      )}
      renderers={{
        id: signedId,
        code: signedId,
        percent: (v) => `${String(v)}%`,
        starts_at: signedId,
        ends_at: (v) => (v === null ? 'null (no end date)' : signedId(v)),
        seat_cap: (v) => (v === null ? 'null (no seat cap)' : String(v)),
      }}
      send={(envelope, key) =>
        write(() =>
          api.post<{ id: string; status: 'SCHEDULED' }>(
            apiPath`/api/v1/admin/pricing/campaigns/${c.id}/approve`,
            envelope,
            { idempotencyKey: key },
          ),
        )
      }
      onDone={async () => {
        await refresh();
        onClose();
        showToast('CAMPAIGN SCHEDULED (admin_audit_log)', `It starts at ${utc(c.starts_at)}.`);
      }}
    />
  );
}

function RejectModal({ open, campaign: c, onClose }: ModalProps) {
  const { refresh, write } = useCampaignWrite();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="CAMPAIGN_REJECT"
      title={`Reject proposal ${c.code}`}
      verb="reject →"
      explain={campaignMessage}
      build={() => ({ id: c.id })}
      effect={() =>
        `The proposal (${String(c.percent)}%, starting ${utc(c.starts_at)}) is closed for good and nothing changes for customers. The decision is written to admin_audit_log.`
      }
      renderers={{ id: signedId }}
      send={(envelope, key) =>
        write(() =>
          api.post<{ id: string; status: 'REJECTED' }>(
            apiPath`/api/v1/admin/pricing/campaigns/${c.id}/reject`,
            envelope,
            { idempotencyKey: key },
          ),
        )
      }
      onDone={async () => {
        await refresh();
        onClose();
        showToast('CAMPAIGN REJECTED (admin_audit_log)', 'Nothing changed for customers.');
      }}
    />
  );
}

function CancelModal({ open, campaign: c, onClose }: ModalProps) {
  const { refresh, write } = useCampaignWrite();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="CAMPAIGN_CANCEL"
      title={`Cancel scheduled campaign ${c.code}`}
      verb="cancel the campaign →"
      explain={campaignMessage}
      build={() => ({ id: c.id })}
      effect={() =>
        `The campaign (${String(c.percent)}%, scheduled for ${utc(c.starts_at)}) never starts. A cancellation is final (possible until 60 seconds before the start) and written to admin_audit_log.`
      }
      renderers={{ id: signedId }}
      send={(envelope, key) =>
        write(() =>
          api.post<{ id: string; status: 'CANCELLED' }>(
            apiPath`/api/v1/admin/pricing/campaigns/${c.id}/cancel`,
            envelope,
            { idempotencyKey: key },
          ),
        )
      }
      onDone={async () => {
        await refresh();
        onClose();
        showToast('CAMPAIGN CANCELLED (admin_audit_log)', 'The scheduled campaign will not start.');
      }}
    />
  );
}

function EndModal({ open, campaign: c, onClose }: ModalProps) {
  const { refresh, write } = useCampaignWrite();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="CAMPAIGN_END"
      title={`End campaign ${c.code} now`}
      verb="end it now →"
      explain={campaignMessage}
      build={() => ({ id: c.id })}
      effect={() =>
        `The campaign (${String(c.percent)}%) stops now and cannot be restarted: new quotes use the ordinary prices, and open orders keep the price they were made with. The decision is written to admin_audit_log.`
      }
      renderers={{ id: signedId }}
      send={(envelope, key) =>
        write(() =>
          api.post<{ id: string; status: 'ENDED' }>(
            apiPath`/api/v1/admin/pricing/campaigns/${c.id}/end`,
            envelope,
            { idempotencyKey: key },
          ),
        )
      }
      onDone={async () => {
        await refresh();
        onClose();
        showToast('CAMPAIGN ENDED (admin_audit_log)', 'New quotes use the ordinary prices.');
      }}
    />
  );
}

const MODALS: Readonly<Record<Decision, (props: ModalProps) => ComponentChildren>> = {
  approve: ApproveModal,
  reject: RejectModal,
  cancel: CancelModal,
  end: EndModal,
  withdraw: WithdrawModal,
};
