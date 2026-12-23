import { apiPath } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { ConfirmModal, Field, StepUpModal, useDialogSubject, visibleText } from '../../ui/actions';
import { eur, newId, parseEurToCents, shortId, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import {
  EDITABLE_CATALOG,
  PRICE_REASON_CODES,
  TIERS,
  VIOLATION_TEXT,
  catalogsQuery,
  historyQuery,
  instantOfUtcInput,
  pctOfBps,
  signedInstant,
  signedPct,
  validateQuery,
  type PriceCandidate,
  type PriceReasonCode,
  type PriceSet,
  type PriceValidation,
} from './pricing-data';

/** How long the form waits after the last keystroke before it asks the server to validate (debounce). */
export const VALIDATE_DEBOUNCE_MS = 400;

const STATUS_TONE: Readonly<Record<string, string>> = {
  PROPOSED: 'cobalt',
  SCHEDULED: 'amber',
  WITHDRAWN: 'neutral',
  REJECTED: 'crimson',
  CANCELLED: 'neutral',
};

const tiersOf = (s: PriceSet): string =>
  `${eur(s.t1_eur_cents)} / ${eur(s.t2_eur_cents)} / ${eur(s.t3_eur_cents)}`;
const who = (id: string | null, me: string): string =>
  id === null ? 'SEED' : id === me ? 'You' : shortId(id);

/**
 * Pricing (docs/08 Module 6 "Pricing Manager", narrowed by ADR-S-T7-23): the Option C list in force, the scheduled lists, the open
 * proposals and the history; a proposal form validated by the server as the operator types (violations, worst margin vs the floor, delta
 * per tier, approx AZN, all the server's); propose / withdraw / reject (confirmed) and approve / cancel (SUPER_ADMIN step-ups over the
 * stored row, whose hash the SQL recomputes). The four-eyes and timing rules are the server's; the form states them and renders the refusal.
 */
export function Pricing() {
  const { me, caps } = useMe();
  const myId = me?.admin_id ?? '';
  const catalogs = useQuery(catalogsQuery);
  const history = useQuery(historyQuery);
  const decide = useDialogSubject<{
    readonly set: PriceSet;
    readonly kind: 'approve' | 'cancel' | 'withdraw' | 'reject';
  }>();
  const canWork = caps.has('PRICE_CATALOG_WORK');
  const canApprove = caps.has('PRICE_SET_APPROVE');
  const canCancel = caps.has('PRICE_SET_CANCEL');
  const c = catalogs.data;
  const optionC = c?.current.find((s) => s.catalog === EDITABLE_CATALOG);

  return (
    <>
      <section class="editorial-slab" aria-labelledby="m6PriceNowTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">IN FORCE NOW &middot; VAT-INCLUSIVE &middot; PER APPLICATION</div>
            <h2 class="slab-title" id="m6PriceNowTitle">
              Current Price Lists
            </h2>
          </div>
          <div class="slab-header-right">
            <span class="meta-pill mono">
              {canApprove ? 'SUPER_ADMIN DECIDES' : canWork ? 'YOU MAY PROPOSE' : 'READ-ONLY'}
            </span>
          </div>
        </div>
        {catalogs.isPending ? (
          <Loading what="the price lists" />
        ) : catalogs.isError ? (
          <OpsProblem error={catalogs.error} onRetry={() => void catalogs.refetch()} />
        ) : catalogs.data.current.length === 0 ? (
          <Note>No price list is in force.</Note>
        ) : (
          <div class={styles.tiers} data-testid="price-current">
            {catalogs.data.current.flatMap((s) =>
              TIERS.map((t) => (
                <div class="drawer-kpi-box" key={`${s.id}-${t}`}>
                  <div class="drawer-kpi-label mono">
                    {s.catalog === EDITABLE_CATALOG ? 'OPTION C' : 'BETA (FROZEN)'} &middot; {t}
                  </div>
                  <div class="drawer-kpi-val mono">
                    {eur(t === 'T1' ? s.t1_eur_cents : t === 'T2' ? s.t2_eur_cents : s.t3_eur_cents)}
                  </div>
                </div>
              )),
            )}
          </div>
        )}
        {optionC === undefined ? null : (
          <p class="slab-hint">
            Option C in force since {utc(optionC.effective_from)} ({optionC.reason_code}). Open orders and
            payment links keep the price they were made with; only new quotes use a new list.
          </p>
        )}
      </section>

      <section class="editorial-slab" aria-labelledby="m6PriceQueueTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">PROPOSED &rarr; APPROVED (STEP-UP) &rarr; SCHEDULED</div>
            <h2 class="slab-title" id="m6PriceQueueTitle">
              Scheduled &amp; Proposed
            </h2>
          </div>
        </div>
        <p class="slab-hint">
          Only a SUPER_ADMIN approves, with a passkey. The approver is never the proposer, except a
          SUPER_ADMIN&rsquo;s own proposal that takes effect at least 24 hours after the approval; any other
          approval needs at least 5 minutes before the start. A scheduled list can be cancelled until 60
          seconds before it starts; a rollback is a new proposal.
        </p>
        {c === undefined ? null : c.scheduled.length + c.proposals.length === 0 ? (
          <Note testId="price-queue-empty">No list is proposed or scheduled.</Note>
        ) : (
          <TableScroll label="Scheduled and proposed price lists">
            <table class="swiss-table" data-testid="price-queue">
              <caption class={styles.srOnly}>Scheduled and proposed price lists</caption>
              <thead>
                <tr>
                  <th scope="col">STATUS</th>
                  <th scope="col">T1 / T2 / T3</th>
                  <th scope="col">STARTS</th>
                  <th scope="col">REASON</th>
                  <th scope="col">PROPOSER</th>
                  <th scope="col">
                    <span class={styles.srOnly}>Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {[...c.scheduled, ...c.proposals].map((s) => (
                  <tr key={s.id} data-price-set={s.id}>
                    <td>
                      <span class={`semantic-pill semantic-pill--${STATUS_TONE[s.status] ?? 'neutral'} mono`}>
                        {s.status}
                      </span>
                    </td>
                    <td class="mono">{tiersOf(s)}</td>
                    <td class="mono">{utc(s.effective_from)}</td>
                    <td class="mono">{s.reason_code}</td>
                    <td class="mono">{who(s.proposed_by_admin_id, myId)}</td>
                    <td>
                      <div class={styles.actions}>
                        {s.status === 'PROPOSED' && canApprove ? (
                          <button
                            type="button"
                            class="btn-ink btn-xs"
                            onClick={() => decide.show({ set: s, kind: 'approve' })}
                          >
                            Approve…
                          </button>
                        ) : null}
                        {s.status === 'PROPOSED' && canWork && s.proposed_by_admin_id === myId ? (
                          <button
                            type="button"
                            class="btn-neutral btn-xs"
                            onClick={() => decide.show({ set: s, kind: 'withdraw' })}
                          >
                            Withdraw…
                          </button>
                        ) : null}
                        {/* R6 N-5: the database lets only a PRICE_SET_APPROVE holder reject another's proposal */}
                        {s.status === 'PROPOSED' &&
                        canWork &&
                        caps.has('PRICE_SET_APPROVE') &&
                        s.proposed_by_admin_id !== myId ? (
                          <button
                            type="button"
                            class="btn-neutral btn-xs"
                            onClick={() => decide.show({ set: s, kind: 'reject' })}
                          >
                            Reject…
                          </button>
                        ) : null}
                        {s.status === 'SCHEDULED' && canCancel ? (
                          <button
                            type="button"
                            class="btn-neutral btn-xs"
                            onClick={() => decide.show({ set: s, kind: 'cancel' })}
                          >
                            Cancel…
                          </button>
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

      {canWork && optionC !== undefined ? <ProposalForm basedOn={optionC} /> : null}

      <section class="editorial-slab" aria-labelledby="m6PriceHistoryTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">IMMUTABLE ROWS &middot; NEWEST FIRST</div>
            <h2 class="slab-title" id="m6PriceHistoryTitle">
              Price History
            </h2>
          </div>
        </div>
        {history.isPending ? (
          <Loading what="the price history" />
        ) : history.isError ? (
          <OpsProblem error={history.error} onRetry={() => void history.refetch()} />
        ) : (
          <TableScroll label="Price history">
            <table class="swiss-table swiss-table--compact" data-testid="price-history">
              <caption class={styles.srOnly}>Price history</caption>
              <thead>
                <tr>
                  <th scope="col">CATALOG</th>
                  <th scope="col">STATUS</th>
                  <th scope="col">T1 / T2 / T3</th>
                  <th scope="col">STARTS</th>
                  <th scope="col">REASON</th>
                  <th scope="col">PROPOSED</th>
                  <th scope="col">DECIDED</th>
                </tr>
              </thead>
              <tbody>
                {history.data.entries.map((s) => (
                  <tr key={s.id} data-price-set={s.id}>
                    <td class="mono">{s.catalog === EDITABLE_CATALOG ? 'OPTION C' : 'BETA'}</td>
                    <td>
                      <span
                        class={`semantic-pill semantic-pill--${s.active ? 'emerald' : (STATUS_TONE[s.status] ?? 'neutral')} mono`}
                      >
                        {s.active ? 'IN FORCE' : s.status}
                      </span>
                    </td>
                    <td class="mono">{tiersOf(s)}</td>
                    <td class="mono">{utc(s.effective_from)}</td>
                    <td class="mono">{s.reason_code}</td>
                    <td class="mono">
                      {who(s.proposed_by_admin_id, myId)} &middot; {utc(s.proposed_at)}
                    </td>
                    <td class="mono">
                      {s.decided_at === null
                        ? '—'
                        : `${who(s.decided_by_admin_id, myId)} · ${utc(s.decided_at)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </section>

      {decide.subject === null ? null : decide.subject.kind === 'approve' ? (
        <ApproveModal key={decide.key} open={decide.open} set={decide.subject.set} onClose={decide.hide} />
      ) : decide.subject.kind === 'cancel' ? (
        <CancelModal key={decide.key} open={decide.open} set={decide.subject.set} onClose={decide.hide} />
      ) : (
        <DecideModal
          key={decide.key}
          open={decide.open}
          set={decide.subject.set}
          kind={decide.subject.kind}
          onClose={decide.hide}
        />
      )}
    </>
  );
}

/** The validation panel: every figure is the server's answer for exactly these inputs. */
function ValidationPanel({ v }: { readonly v: PriceValidation }) {
  const m = v.worst_margin;
  return (
    <div data-testid="price-validation">
      <div class="drawer-kpi-row">
        {TIERS.map((t) => (
          <div class="drawer-kpi-box" key={t}>
            <div class="drawer-kpi-label mono">{t} vs IN FORCE &middot; &asymp; AZN</div>
            <div class="drawer-kpi-val mono">
              {signedPct(v.delta_pct[t])} &middot; &asymp;{String(v.approx_azn[t])} ₼
            </div>
          </div>
        ))}
      </div>
      {m === null ? (
        <p class="slab-hint">The margin proof did not run (the tiers are not in order).</p>
      ) : (
        <div class={`cohort-note-bar${m.bps < m.floor_bps ? ' exit-high' : ''}`}>
          <span>
            Worst margin <strong class="mono">{pctOfBps(m.bps)}</strong> vs floor{' '}
            <span class="mono">{pctOfBps(m.floor_bps)}</span> &middot; basket{' '}
            <span class="mono">{m.basket.join('+')}</span> &middot; {m.scenario}
          </span>
        </div>
      )}
      {v.violations.length === 0 ? (
        <div class="locked-box-head mono" data-testid="price-ok">
          &#10003; NO RULE BROKEN &middot; READY TO PROPOSE
        </div>
      ) : (
        <div role="alert" data-testid="price-violations">
          <ul class="form-error mono">
            {v.violations.map((code) => (
              <li key={code}>
                {code}: {VIOLATION_TEXT[code] ?? 'a rule of the price policy'}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ProposalForm({ basedOn }: { readonly basedOn: PriceSet }) {
  const proposeDialog = useDialogSubject<{
    readonly candidate: PriceCandidate;
    readonly reason: PriceReasonCode;
  }>();
  const [t1, setT1] = useState(String(basedOn.t1_eur_cents / 100));
  const [t2, setT2] = useState(String(basedOn.t2_eur_cents / 100));
  const [t3, setT3] = useState(String(basedOn.t3_eur_cents / 100));
  const [start, setStart] = useState('');
  const [reason, setReason] = useState<PriceReasonCode | ''>('');
  const candidate = useMemo((): PriceCandidate | null => {
    const [a, b, c] = [parseEurToCents(t1), parseEurToCents(t2), parseEurToCents(t3)];
    const at = instantOfUtcInput(start);
    if (a === null || b === null || c === null || at === null || a < 1 || b < 1 || c < 1) return null;
    return { t1_eur_cents: a, t2_eur_cents: b, t3_eur_cents: c, effective_from: at };
  }, [t1, t2, t3, start]);
  // validate-as-you-type: the server is asked once the operator pauses (VALIDATE_DEBOUNCE_MS)
  const [asked, setAsked] = useState<PriceCandidate | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setAsked(candidate), VALIDATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [candidate]);
  const validation = useQuery({
    ...validateQuery(asked ?? { t1_eur_cents: 0, t2_eur_cents: 0, t3_eur_cents: 0, effective_from: '' }),
    enabled: asked !== null,
  });
  const current = asked !== null && candidate !== null && JSON.stringify(asked) === JSON.stringify(candidate);
  const ready = current && validation.data?.ok === true && reason !== '';
  const tierInput = (id: string, label: string, value: string, set: (v: string) => void) => (
    <Field id={id} label={label}>
      <input
        id={id}
        class={`filter-select ${styles.input}`}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        onInput={(e) => set(e.currentTarget.value)}
      />
    </Field>
  );
  return (
    <section class="editorial-slab" aria-labelledby="m6ProposeTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">OPTION C &middot; VALIDATED BY THE SERVER AS YOU TYPE</div>
          <h2 class="slab-title" id="m6ProposeTitle">
            Propose a Price List
          </h2>
        </div>
      </div>
      <div class={styles.form}>
        {tierInput('priceT1', 'T1 (EUR, WHOLE)', t1, setT1)}
        {tierInput('priceT2', 'T2 (EUR, WHOLE)', t2, setT2)}
        {tierInput('priceT3', 'T3 (EUR, WHOLE)', t3, setT3)}
        <Field id="priceStart" label="STARTS AT (UTC)">
          <input
            id="priceStart"
            type="datetime-local"
            class={`filter-select ${styles.input}`}
            value={start}
            onInput={(e) => setStart(e.currentTarget.value)}
          />
        </Field>
        <Field id="priceReason" label="REASON CODE">
          <select
            id="priceReason"
            class="filter-select"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value as PriceReasonCode | '')}
          >
            <option value="">Choose a reason…</option>
            {PRICE_REASON_CODES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </Field>
        <div class="form-field">
          <span class="mono form-label">BASED ON</span>
          <span class="mono">{tiersOf(basedOn)}</span>
        </div>
      </div>
      <div aria-live="polite" class={styles.serverCheck}>
        {candidate === null ? (
          <Note>Type the three tiers and the start (UTC) to see the server&rsquo;s check.</Note>
        ) : !current || validation.isPending || validation.isFetching ? (
          <Loading what="the server's check" />
        ) : validation.isError ? (
          <OpsProblem error={validation.error} />
        ) : (
          <ValidationPanel v={validation.data} />
        )}
      </div>
      <div class={styles.actions}>
        <button
          type="button"
          class="btn-ink"
          disabled={!ready}
          onClick={() => {
            if (candidate !== null && reason !== '') proposeDialog.show({ candidate, reason });
          }}
        >
          Propose…
        </button>
      </div>
      {proposeDialog.subject === null ? null : (
        <ProposeModal
          key={proposeDialog.key}
          open={proposeDialog.open}
          candidate={proposeDialog.subject.candidate}
          reason={proposeDialog.subject.reason}
          onClose={proposeDialog.hide}
        />
      )}
    </section>
  );
}

function ProposeModal({
  open,
  candidate,
  reason,
  onClose,
}: {
  readonly open: boolean;
  readonly candidate: PriceCandidate;
  readonly reason: PriceReasonCode;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  // the proposal's id is chosen here: it is the route's idempotency key and the id the approver later signs
  const [id] = useState(newId);
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · PRICE_SET_PROPOSE"
      title="Propose this price list"
      confirmLabel="Propose →"
      run={(key) =>
        api.post<{ id: string; status: 'PROPOSED'; created: boolean }>(
          apiPath`/api/v1/admin/pricing/proposals`,
          { catalog: EDITABLE_CATALOG, ...candidate, id, reason_code: reason },
          { idempotencyKey: key },
        )
      }
      onDone={async () => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'pricing'] });
        onClose();
        showToast('PRICE LIST PROPOSED (admin_audit_log)', 'It waits for a SUPER_ADMIN’s approval.');
      }}
    >
      <p class="slab-hint">
        Nothing changes for customers until a SUPER_ADMIN approves it with a passkey; it then takes effect at
        the start below. The server re-checks every rule now.
      </p>
      <div class="grad-summary-strip mono">
        <span>T1 {eur(candidate.t1_eur_cents)}</span>
        <span>T2 {eur(candidate.t2_eur_cents)}</span>
        <span>T3 {eur(candidate.t3_eur_cents)}</span>
        <span>STARTS {utc(candidate.effective_from)}</span>
        <span>{reason}</span>
        <span>ID {shortId(id)}</span>
      </div>
    </ConfirmModal>
  );
}

function DecideModal({
  open,
  set,
  kind,
  onClose,
}: {
  readonly open: boolean;
  readonly set: PriceSet;
  readonly kind: 'withdraw' | 'reject';
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker={`AUDIT-LOGGED · PRICE_SET_${kind.toUpperCase()}`}
      title={`${kind === 'withdraw' ? 'Withdraw' : 'Reject'} proposal ${shortId(set.id)}`}
      confirmLabel={kind === 'withdraw' ? 'Withdraw →' : 'Reject →'}
      run={(key) =>
        kind === 'withdraw'
          ? api.post<{ id: string; status: string }>(
              apiPath`/api/v1/admin/pricing/proposals/${set.id}/withdraw`,
              {},
              { idempotencyKey: key },
            )
          : api.post<{ id: string; status: string }>(
              apiPath`/api/v1/admin/pricing/proposals/${set.id}/reject`,
              {},
              { idempotencyKey: key },
            )
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'pricing'] });
        onClose();
        showToast(
          `PRICE LIST ${r.status} (admin_audit_log)`,
          `Proposal ${shortId(r.id)} is closed; nothing changed for customers.`,
        );
      }}
    >
      <p class="slab-hint">
        The proposal ({tiersOf(set)}, starting {utc(set.effective_from)}) is closed for good; a new list needs
        a new proposal.
      </p>
    </ConfirmModal>
  );
}

function ApproveModal({
  open,
  set,
  onClose,
}: {
  readonly open: boolean;
  readonly set: PriceSet;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="PRICE_SET_APPROVE"
      title={`Approve price list ${shortId(set.id)}`}
      verb="approve →"
      build={() => ({
        id: set.id,
        t1_eur_cents: set.t1_eur_cents,
        t2_eur_cents: set.t2_eur_cents,
        t3_eur_cents: set.t3_eur_cents,
        effective_from: signedInstant(set.effective_from),
      })}
      effect={(p) =>
        `From ${utc(p.effective_from)} every new quote uses T1 ${eur(p.t1_eur_cents)}, T2 ${eur(p.t2_eur_cents)}, T3 ${eur(p.t3_eur_cents)} (Option C, VAT-inclusive). The database recomputes this payload from the stored proposal and checks the four-eyes and timing rules; the approval is written to admin_audit_log.`
      }
      renderers={{
        id: (v) => <span class="mono">{visibleText(v)}</span>,
        t1_eur_cents: (v) => `${String(v)} (${eur(v)})`,
        t2_eur_cents: (v) => `${String(v)} (${eur(v)})`,
        t3_eur_cents: (v) => `${String(v)} (${eur(v)})`,
        effective_from: (v) => <span class="mono">{visibleText(v)}</span>,
      }}
      send={(envelope, key) =>
        api.post<{ id: string; status: 'SCHEDULED' }>(
          apiPath`/api/v1/admin/pricing/proposals/${set.id}/approve`,
          envelope,
          {
            idempotencyKey: key,
          },
        )
      }
      onDone={async () => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'pricing'] });
        onClose();
        showToast('PRICE LIST SCHEDULED (admin_audit_log)', `It takes effect at ${utc(set.effective_from)}.`);
      }}
    />
  );
}

function CancelModal({
  open,
  set,
  onClose,
}: {
  readonly open: boolean;
  readonly set: PriceSet;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="PRICE_SET_CANCEL"
      title={`Cancel scheduled price list ${shortId(set.id)}`}
      verb="cancel the list →"
      build={() => ({ id: set.id })}
      effect={() =>
        `The list ${tiersOf(set)} scheduled for ${utc(set.effective_from)} never takes effect; the list in force stays. A cancellation is final (possible until 60 seconds before the start) and written to admin_audit_log.`
      }
      renderers={{ id: (v) => <span class="mono">{visibleText(v)}</span> }}
      send={(envelope, key) =>
        api.post<{ id: string; status: 'CANCELLED' }>(
          apiPath`/api/v1/admin/pricing/sets/${set.id}/cancel`,
          envelope,
          {
            idempotencyKey: key,
          },
        )
      }
      onDone={async () => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'pricing'] });
        onClose();
        showToast('PRICE LIST CANCELLED (admin_audit_log)', 'The scheduled list will not take effect.');
      }}
    />
  );
}
