import { apiPath } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import {
  ConfirmModal,
  describedBy,
  Field,
  SignedText,
  StepUpModal,
  useDialogSubject,
  visibleText,
  type PayloadRenderers,
  type StepUpPayloadOf,
} from '../../ui/actions';
import { eur, int, parseUsdToMicros, shortId, usdMicros, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import { staffReasonError } from '../m2/data';
import {
  CHANNEL_SHAPE,
  MAIL_TEMPLATES,
  PROMO_BENEFICIARY_SHAPE,
  PROMO_BOUNTY_MAX_CENTS,
  PROMO_CODE_SHAPE,
  PROMO_KINDS,
  SETTLEMENT_ACTIONS,
  SETTLEMENT_NOTE_CODES,
  SETTLEMENT_RESOLUTIONS,
  TICKET_REF_SHAPE,
  canRetryNow,
  UTM_SHAPE,
  obligationsQuery,
  payoutsQuery,
  promosQuery,
  spendQuery,
  type ObligationRow,
  type SettlementScope,
} from './ledger-data';

const ACTIVE_PILL = (active: boolean) => (
  <span class={`semantic-pill semantic-pill--${active ? 'emerald' : 'neutral'} mono`}>
    {active ? 'ACTIVE' : 'INACTIVE'}
  </span>
);

// ---- promo codes ---------------------------------------------------------------------------------------------------------------------
/**
 * The ops-minted promo codes (partner / ambassador; a student's own PRM- code is never listed) and the PROMO_MINT step-up. The discount is
 * not a field: the column pins it (U-6), so it is shown from the server's rows, never chosen.
 */
export function Promos() {
  const { caps } = useMe();
  const list = useQuery(promosQuery);
  const mint = useDialogSubject<true>();
  return (
    <section class="editorial-slab" aria-labelledby="m6PromosTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">OPS-MINTED CODES &middot; IELTS PARTNER &amp; AMBASSADOR</div>
          <h2 class="slab-title" id="m6PromosTitle">
            Promo Codes
          </h2>
        </div>
        {caps.has('PROMO_MINT') ? (
          <div class="slab-header-right">
            <button type="button" class="btn-ink btn-xs" onClick={() => mint.show(true)}>
              Mint code…
            </button>
          </div>
        ) : null}
      </div>
      {list.isPending ? (
        <Loading what="the promo codes" />
      ) : list.isError ? (
        <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.promos.length === 0 ? (
        <Note testId="promos-empty">No partner or ambassador code has been minted.</Note>
      ) : (
        <TableScroll label="Promo codes">
          <table class="swiss-table" data-testid="promos-table">
            <caption class={styles.srOnly}>Promo codes</caption>
            <thead>
              <tr>
                <th scope="col">CODE</th>
                <th scope="col">KIND</th>
                <th scope="col">BENEFICIARY</th>
                <th scope="col" class="num">
                  DISCOUNT
                </th>
                <th scope="col" class="num">
                  BOUNTY
                </th>
                <th scope="col" class="num">
                  PAID USES
                </th>
                <th scope="col">STATE</th>
                <th scope="col">CREATED</th>
              </tr>
            </thead>
            <tbody>
              {list.data.promos.map((p) => (
                <tr key={p.code}>
                  <th scope="row" class="mono">
                    {p.code}
                  </th>
                  <td class="mono">{p.kind}</td>
                  <td class="mono">{p.beneficiary_ref ?? '—'}</td>
                  <td class="num">{eur(p.discount_eur_cents)}</td>
                  <td class="num">{eur(p.partner_bounty_cents)}</td>
                  <td class="num">{int(p.paid_uses)}</td>
                  <td>{ACTIVE_PILL(p.active)}</td>
                  <td class="mono">{utc(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {mint.subject === null ? null : <MintModal key={mint.key} open={mint.open} onClose={mint.hide} />}
    </section>
  );
}

function MintModal({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
  const queryClient = useQueryClient();
  const codeRef = useRef<HTMLInputElement>(null);
  const [code, setCode] = useState('');
  const [kind, setKind] = useState<(typeof PROMO_KINDS)[number]>('IELTS_PARTNER');
  const [beneficiary, setBeneficiary] = useState('');
  const [bounty, setBounty] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="PROMO_MINT"
      title="Mint a promo code"
      verb="mint →"
      initialFocus={() => codeRef.current}
      form={
        <div class={styles.form}>
          <Field id="promoCode" label="CODE (A–Z, 0–9, -)" error={errors['code']}>
            <input
              ref={codeRef}
              id="promoCode"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              spellcheck={false}
              maxLength={32}
              value={code}
              onInput={(e) => setCode(e.currentTarget.value.toUpperCase())}
              {...describedBy('promoCode', errors['code'])}
            />
          </Field>
          <Field id="promoKind" label="KIND">
            <select
              id="promoKind"
              class="filter-select"
              value={kind}
              onChange={(e) => setKind(e.currentTarget.value as (typeof PROMO_KINDS)[number])}
            >
              {PROMO_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </Field>
          <Field
            id="promoBeneficiary"
            label="BENEFICIARY REF (OPS BOOKS ID, NEVER A NAME)"
            error={errors['beneficiary']}
          >
            <input
              id="promoBeneficiary"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              spellcheck={false}
              maxLength={64}
              value={beneficiary}
              onInput={(e) => setBeneficiary(e.currentTarget.value)}
              {...describedBy('promoBeneficiary', errors['beneficiary'])}
            />
          </Field>
          <Field id="promoBounty" label="PARTNER BOUNTY (CENTS, OPTIONAL)" error={errors['bounty']}>
            <input
              id="promoBounty"
              class={`filter-select ${styles.input}`}
              inputMode="numeric"
              autoComplete="off"
              value={bounty}
              onInput={(e) => setBounty(e.currentTarget.value)}
              {...describedBy('promoBounty', errors['bounty'])}
            />
          </Field>
          <div class={styles.wide}>
            <Field id="promoReason" label="MANDATORY AUDIT REASON (MIN 3 CHARS)" error={errors['reason']}>
              <input
                id="promoReason"
                class={`filter-select ${styles.input}`}
                autoComplete="off"
                maxLength={500}
                value={reason}
                onInput={(e) => setReason(e.currentTarget.value)}
                {...describedBy('promoReason', errors['reason'])}
              />
            </Field>
          </div>
        </div>
      }
      build={() => {
        const e: Record<string, string> = {};
        if (!PROMO_CODE_SHAPE.test(code))
          e['code'] = '4–32 characters A–Z, 0–9 and single dashes; never the PRM- prefix.';
        if (!PROMO_BENEFICIARY_SHAPE.test(beneficiary))
          e['beneficiary'] = '3–64 characters a–z, 0–9, . _ -, starting with a letter or digit.';
        const b = bounty.trim();
        const cents = b === '' ? undefined : /^\d{1,4}$/.test(b) ? Number(b) : Number.NaN;
        if (cents !== undefined && (Number.isNaN(cents) || cents < 1 || cents > PROMO_BOUNTY_MAX_CENTS))
          e['bounty'] =
            `Whole cents from 1 to ${String(PROMO_BOUNTY_MAX_CENTS)} (${eur(PROMO_BOUNTY_MAX_CENTS)}), or empty.`;
        const r = staffReasonError(reason);
        if (r !== null) e['reason'] = r;
        setErrors(e);
        if (Object.keys(e).length > 0) return null;
        // an absent bounty is OMITTED, never null (the payload is hashed as canonical JSON)
        return {
          code,
          kind,
          beneficiary_ref: beneficiary,
          ...(cents === undefined ? {} : { partner_bounty_cents: cents }),
          reason: reason.trim(),
        };
      }}
      effect={(p) =>
        `Creates the ${p.kind} code ${p.code} for ${p.beneficiary_ref}. Its discount is fixed by the database; ${p.partner_bounty_cents === undefined ? 'no partner bounty' : `a partner bounty of ${eur(p.partner_bounty_cents)}`}. Written to admin_audit_log.`
      }
      renderers={{
        code: (v) => <span class="mono">{visibleText(v)}</span>,
        kind: (v) => <span class="mono">{visibleText(v)}</span>,
        beneficiary_ref: (v) => <span class="mono">{visibleText(v)}</span>,
        partner_bounty_cents: (v) => (v === undefined ? 'absent' : `${String(v)} (${eur(v)})`),
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ code: string; kind: string }>(apiPath`/api/v1/admin/promos`, envelope, {
          idempotencyKey: key,
        })
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'promos'] });
        onClose();
        showToast('PROMO MINTED (admin_audit_log)', `${r.code} (${r.kind}) is live.`);
      }}
    />
  );
}

// ---- settlement obligations ----------------------------------------------------------------------------------------------------------
type ObligationMove = { readonly row: ObligationRow; readonly kind: 'mail' | 'resolve' | 'retry' };

/**
 * The settlement obligations that need a human (ENG-T4 section 4.4): resend the customer mail (OPS_MAIL_RESEND) and claim / abort / settle a
 * manual payout (SETTLEMENT_RESOLVE). The server checks the payment facts at Stripe before it settles; its refusal names the rule.
 */
export function Settlement() {
  const { caps } = useMe();
  const [scope, setScope] = useState<SettlementScope>('NEEDS_HUMAN');
  const list = useQuery(obligationsQuery(scope));
  const move = useDialogSubject<ObligationMove>();
  const canMail = caps.has('OPS_MAIL_RESEND');
  const canResolve = caps.has('SETTLEMENT_RESOLVE');
  return (
    <section class="editorial-slab" aria-labelledby="m6SettlementTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">MANUAL PAYOUTS &middot; FAILED REFUNDS &middot; UNKNOWN ORDERS</div>
          <h2 class="slab-title" id="m6SettlementTitle">
            Settlement Obligations
          </h2>
        </div>
        <div class="slab-header-right">
          <div class="seg-group seg-group--xs" role="group" aria-label="Obligations shown">
            {(['NEEDS_HUMAN', 'ALL'] as const).map((s) => (
              <button
                key={s}
                type="button"
                class={`seg-btn${s === scope ? ' is-active' : ''}`}
                aria-pressed={s === scope}
                onClick={() => setScope(s)}
              >
                {s === 'NEEDS_HUMAN' ? 'Needs a human' : 'All'}
              </button>
            ))}
          </div>
        </div>
      </div>
      {list.isPending ? (
        <Loading what="the obligations" />
      ) : list.isError ? (
        <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.obligations.length === 0 ? (
        <Note testId="settlement-empty">
          {scope === 'NEEDS_HUMAN' ? 'No obligation needs a human.' : 'No settlement obligation exists.'}
        </Note>
      ) : (
        <TableScroll label="Settlement obligations">
          <table class="swiss-table" data-testid="settlement-table">
            <caption class={styles.srOnly}>Settlement obligations</caption>
            <thead>
              <tr>
                <th scope="col">OBLIGATION</th>
                <th scope="col">KIND</th>
                <th scope="col">STATUS</th>
                <th scope="col">ORDER</th>
                <th scope="col" class="num">
                  AMOUNT
                </th>
                <th scope="col">REASON</th>
                <th scope="col" class="num">
                  ATTEMPTS
                </th>
                <th scope="col">RESOLUTION</th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.obligations.map((o) => (
                <tr key={o.id}>
                  <th scope="row" class="mono" title={o.id}>
                    {shortId(o.id)}
                  </th>
                  <td class="mono">{o.kind}</td>
                  <td class="mono">{o.status}</td>
                  <td class="mono" title={o.order_id ?? undefined}>
                    {shortId(o.order_id)}
                  </td>
                  <td class="num">{eur(o.amount_eur_cents)}</td>
                  <td class="mono">{o.reason_code}</td>
                  <td class="num">{int(o.attempts)}</td>
                  <td class="mono">{o.ops_resolution ?? o.dispute_status ?? '—'}</td>
                  <td>
                    <div class={styles.actions}>
                      {canMail ? (
                        <button
                          type="button"
                          class="btn-neutral btn-xs"
                          onClick={() => move.show({ row: o, kind: 'mail' })}
                        >
                          Resend mail…<span class={styles.srOnly}> {shortId(o.id)}</span>
                        </button>
                      ) : null}
                      {canResolve && canRetryNow(o) ? (
                        <button
                          type="button"
                          class="btn-neutral btn-xs"
                          onClick={() => move.show({ row: o, kind: 'retry' })}
                        >
                          Retry now…<span class={styles.srOnly}> {shortId(o.id)}</span>
                        </button>
                      ) : null}
                      {canResolve ? (
                        <button
                          type="button"
                          class="btn-neutral btn-xs"
                          onClick={() => move.show({ row: o, kind: 'resolve' })}
                        >
                          Resolve…<span class={styles.srOnly}> {shortId(o.id)}</span>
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
      {move.subject === null ? null : move.subject.kind === 'mail' ? (
        <MailModal key={move.key} open={move.open} row={move.subject.row} onClose={move.hide} />
      ) : move.subject.kind === 'retry' ? (
        <RetryModal key={move.key} open={move.open} row={move.subject.row} onClose={move.hide} />
      ) : (
        <ResolveModal key={move.key} open={move.open} row={move.subject.row} onClose={move.hide} />
      )}
    </section>
  );
}

function MailModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: ObligationRow;
  readonly onClose: () => void;
}) {
  const [template, setTemplate] = useState<(typeof MAIL_TEMPLATES)[number]>('manual');
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="OPS_MAIL_RESEND"
      title={`Resend the mail of obligation ${shortId(row.id)}`}
      verb="resend →"
      form={
        <Field id="mailTemplate" label="TEMPLATE">
          <select
            id="mailTemplate"
            class="filter-select"
            value={template}
            onChange={(e) => setTemplate(e.currentTarget.value as (typeof MAIL_TEMPLATES)[number])}
          >
            {MAIL_TEMPLATES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
      }
      build={() => ({ source_obligation_id: row.id, template })}
      effect={(p) =>
        `Queues the ${p.template} mail of this obligation to the customer again (once). Written to admin_audit_log.`
      }
      renderers={{
        source_obligation_id: (v) => <span class="mono">{visibleText(v)}</span>,
        template: (v) => <span class="mono">{visibleText(v)}</span>,
      }}
      send={(envelope, key) =>
        api.post<{ obligation_id: string; enqueued: boolean }>(
          apiPath`/api/v1/admin/settlement-obligations/${row.id}/mail-resend`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={(r) => {
        onClose();
        showToast(
          'MAIL RESEND (admin_audit_log)',
          r.enqueued ? 'The mail is queued.' : 'The same mail was already queued; nothing new.',
        );
      }}
    />
  );
}

const SETTLEMENT_RENDERERS: PayloadRenderers<StepUpPayloadOf<'SETTLEMENT_RESOLVE'>> = {
  obligation_id: (v) => <span class="mono">{visibleText(v)}</span>,
  action: (v) => <span class="mono">{visibleText(v)}</span>,
  resolution: (v) => <span class="mono">{v ?? 'null'}</span>,
  external_ref: (v) => <span class="mono">{v ?? 'null'}</span>,
  note_code: (v) => <span class="mono">{visibleText(v)}</span>,
  ticket_ref: (v) => <span class="mono">{v ?? 'null'}</span>,
  payee_verified_same_as_payer: (v) => (v ? 'true' : 'false'),
};

/** ENG-T8 P13: an obligation waiting after failures is tried again at once. It has its own route and needs the ticket that says what was fixed. */
function RetryModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: ObligationRow;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [ticketRef, setTicketRef] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="SETTLEMENT_RESOLVE"
      title={`Retry obligation ${shortId(row.id)} now`}
      verb="retry now →"
      form={
        <>
          <p class="slab-hint">
            Use this once the cause of the failure is fixed; the ticket says what was fixed.
            {row.last_error === null ? null : (
              <>
                {' '}
                Last error: <span class="mono">{row.last_error}</span>
              </>
            )}
          </p>
          <div class={styles.form}>
            <Field id="retryTicket" label="TICKET REFERENCE (OPS-n)" error={error}>
              <input
                id="retryTicket"
                class={`filter-select ${styles.input}`}
                autoComplete="off"
                maxLength={12}
                value={ticketRef}
                onInput={(e) => setTicketRef(e.currentTarget.value.toUpperCase())}
                {...describedBy('retryTicket', error)}
              />
            </Field>
          </div>
        </>
      }
      build={() => {
        const ticket = ticketRef.trim();
        const bad = TICKET_REF_SHAPE.test(ticket) ? null : 'A ticket reference reads OPS-<number>.';
        setError(bad);
        return bad !== null
          ? null
          : {
              obligation_id: row.id,
              action: 'RETRY_NOW',
              resolution: null,
              external_ref: null,
              note_code: 'RETRY_AFTER_CAUSE_FIXED',
              ticket_ref: ticket,
              payee_verified_same_as_payer: false,
            };
      }}
      effect={(p) =>
        `The system tries obligation ${shortId(p.obligation_id)} again within seconds instead of waiting. If it fails again it waits as long as it would have. Written to admin_audit_log.`
      }
      renderers={SETTLEMENT_RENDERERS}
      send={(envelope, key) =>
        api.post<{ obligation_id: string; action: 'RETRY_NOW' }>(
          apiPath`/api/v1/admin/settlement-obligations/${row.id}/retry-now`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={async () => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'settlement'] });
        onClose();
        showToast(
          'SETTLEMENT RETRY_NOW (admin_audit_log)',
          'The next attempt is due now. Reload in a few seconds.',
        );
      }}
    />
  );
}

function ResolveModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: ObligationRow;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [action, setAction] = useState<(typeof SETTLEMENT_ACTIONS)[number]>('CLAIM');
  const [resolution, setResolution] = useState<(typeof SETTLEMENT_RESOLUTIONS)[number] | ''>('');
  const [externalRef, setExternalRef] = useState('');
  const [note, setNote] = useState<(typeof SETTLEMENT_NOTE_CODES)[number]>('CLAIM_FOR_WIRE_EXECUTION');
  const [ticketRef, setTicketRef] = useState('');
  const [payee, setPayee] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="SETTLEMENT_RESOLVE"
      title={`Resolve obligation ${shortId(row.id)}`}
      verb="resolve →"
      form={
        <div class={styles.form}>
          <Field id="settleAction" label="ACTION">
            <select
              id="settleAction"
              class="filter-select"
              value={action}
              onChange={(e) => setAction(e.currentTarget.value as (typeof SETTLEMENT_ACTIONS)[number])}
            >
              {SETTLEMENT_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </Field>
          <Field id="settleNote" label="NOTE CODE">
            <select
              id="settleNote"
              class="filter-select"
              value={note}
              onChange={(e) => setNote(e.currentTarget.value as (typeof SETTLEMENT_NOTE_CODES)[number])}
            >
              {SETTLEMENT_NOTE_CODES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </Field>
          <Field id="settleResolution" label="RESOLUTION (SETTLE ONLY)">
            <select
              id="settleResolution"
              class="filter-select"
              value={resolution}
              onChange={(e) =>
                setResolution(e.currentTarget.value as (typeof SETTLEMENT_RESOLUTIONS)[number] | '')
              }
            >
              <option value="">none</option>
              {SETTLEMENT_RESOLUTIONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </Field>
          <Field
            id="settleExternal"
            label="EXTERNAL REFERENCE (BANK / STRIPE, OPTIONAL)"
            error={errors['external']}
          >
            <input
              id="settleExternal"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              maxLength={80}
              value={externalRef}
              onInput={(e) => setExternalRef(e.currentTarget.value)}
              {...describedBy('settleExternal', errors['external'])}
            />
          </Field>
          <Field id="settleTicket" label="TICKET REFERENCE (OPS-n, OPTIONAL)" error={errors['ticket']}>
            <input
              id="settleTicket"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              maxLength={12}
              value={ticketRef}
              onInput={(e) => setTicketRef(e.currentTarget.value.toUpperCase())}
              {...describedBy('settleTicket', errors['ticket'])}
            />
          </Field>
          <label class={styles.check}>
            <input type="checkbox" checked={payee} onChange={(e) => setPayee(e.currentTarget.checked)} />
            The payee is verified to be the same person as the payer.
          </label>
        </div>
      }
      build={() => {
        const e: Record<string, string> = {};
        const ext = externalRef.trim();
        const tic = ticketRef.trim();
        if (ext !== '' && (ext.length < 6 || ext.length > 80))
          e['external'] = 'A reference is 6–80 characters, or empty.';
        if (tic !== '' && !TICKET_REF_SHAPE.test(tic))
          e['ticket'] = 'A ticket reference reads OPS-<number>, or empty.';
        setErrors(e);
        if (Object.keys(e).length > 0) return null;
        return {
          obligation_id: row.id,
          action,
          resolution: resolution === '' ? null : resolution,
          external_ref: ext === '' ? null : ext,
          note_code: note,
          ticket_ref: tic === '' ? null : tic,
          payee_verified_same_as_payer: payee,
        };
      }}
      effect={(p) =>
        p.action === 'SETTLE'
          ? `Settles obligation ${shortId(p.obligation_id)} as ${p.resolution ?? '(no resolution)'} after the server re-checks the payment facts at Stripe. A settlement is final. Written to admin_audit_log.`
          : p.action === 'CLAIM'
            ? `Claims obligation ${shortId(p.obligation_id)} for you to execute (no money moves yet). Written to admin_audit_log.`
            : `Releases your claim on obligation ${shortId(p.obligation_id)}. Written to admin_audit_log.`
      }
      renderers={SETTLEMENT_RENDERERS}
      send={(envelope, key) =>
        api.post<{ obligation_id: string; action: string; credits_released: boolean }>(
          apiPath`/api/v1/admin/settlement-obligations/${row.id}/resolve`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'settlement'] });
        onClose();
        showToast(
          `SETTLEMENT ${r.action} (admin_audit_log)`,
          r.credits_released ? 'Credits were released.' : 'Recorded.',
        );
      }}
    />
  );
}

// ---- payouts -------------------------------------------------------------------------------------------------------------------------
/** Partner and ambassador payouts (U-6 vesting rules live in the database): the newest 100, read-only. */
export function Payouts() {
  const list = useQuery(payoutsQuery);
  return (
    <section class="editorial-slab" aria-labelledby="m6PayoutsTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">PARTNER &amp; AMBASSADOR BOUNTIES &middot; NEWEST 100</div>
          <h2 class="slab-title" id="m6PayoutsTitle">
            Payouts
          </h2>
        </div>
      </div>
      {list.isPending ? (
        <Loading what="the payouts" />
      ) : list.isError ? (
        <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.payouts.length === 0 ? (
        <Note testId="payouts-empty">No payout has been recorded.</Note>
      ) : (
        <TableScroll label="Payouts">
          <table class="swiss-table" data-testid="payouts-table">
            <caption class={styles.srOnly}>Payouts</caption>
            <thead>
              <tr>
                <th scope="col">PAYOUT</th>
                <th scope="col">REFEREE ORDER</th>
                <th scope="col">BENEFICIARY</th>
                <th scope="col" class="num">
                  AMOUNT
                </th>
                <th scope="col">STATUS</th>
                <th scope="col">CREATED</th>
              </tr>
            </thead>
            <tbody>
              {list.data.payouts.map((p) => (
                <tr key={p.id}>
                  <th scope="row" class="mono" title={p.id}>
                    {shortId(p.id)}
                  </th>
                  <td class="mono" title={p.referee_order_id}>
                    {shortId(p.referee_order_id)}
                  </td>
                  <td class="mono">
                    {p.beneficiary_kind} {p.beneficiary_ref ?? ''}
                  </td>
                  <td class="num">{eur(p.amount_eur_cents)}</td>
                  <td class="mono">{p.status}</td>
                  <td class="mono">{utc(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </section>
  );
}

// ---- channel spend -------------------------------------------------------------------------------------------------------------------
/** The daily paid-channel spend CB-03 reads (ENG-T6 F-27): one figure per day, channel and utm_source, corrected in place. */
export function Spend() {
  const { caps } = useMe();
  const list = useQuery(spendQuery);
  const enter = useDialogSubject<true>();
  return (
    <section class="editorial-slab" aria-labelledby="m6SpendTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">
            CB-03 INPUT &middot; USD &middot; LAST{' '}
            {list.data === undefined ? '…' : String(list.data.window_days)} DAYS
          </div>
          <h2 class="slab-title" id="m6SpendTitle">
            Channel Spend
          </h2>
        </div>
        {caps.has('CHANNEL_SPEND_WORK') ? (
          <div class="slab-header-right">
            <button type="button" class="btn-ink btn-xs" onClick={() => enter.show(true)}>
              Enter spend…
            </button>
          </div>
        ) : null}
      </div>
      {list.isPending ? (
        <Loading what="the channel spend" />
      ) : list.isError ? (
        <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.entries.length === 0 ? (
        <Note testId="spend-empty">No channel spend has been entered in the window.</Note>
      ) : (
        <TableScroll label="Channel spend per day">
          <table class="swiss-table" data-testid="spend-table">
            <caption class={styles.srOnly}>Channel spend per day</caption>
            <thead>
              <tr>
                <th scope="col">DAY</th>
                <th scope="col">CHANNEL</th>
                <th scope="col">UTM SOURCE</th>
                <th scope="col" class="num">
                  SPEND
                </th>
                <th scope="col">ENTERED BY</th>
              </tr>
            </thead>
            <tbody>
              {list.data.entries.map((e) => (
                <tr key={`${e.day}.${e.channel}.${e.utm_source}`}>
                  <th scope="row" class="mono">
                    {e.day}
                  </th>
                  <td class="mono">{e.channel}</td>
                  <td class="mono">{e.utm_source}</td>
                  <td class="num">{usdMicros(e.spend_usd_micros)}</td>
                  <td class="mono" title={e.entered_by_admin_id}>
                    {shortId(e.entered_by_admin_id)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {enter.subject === null ? null : <SpendModal key={enter.key} open={enter.open} onClose={enter.hide} />}
    </section>
  );
}

function SpendModal({ open, onClose }: { readonly open: boolean; readonly onClose: () => void }) {
  const queryClient = useQueryClient();
  const dayRef = useRef<HTMLInputElement>(null);
  const [day, setDay] = useState('');
  const [channel, setChannel] = useState('');
  const [utm, setUtm] = useState('');
  const [amount, setAmount] = useState('');
  const micros = parseUsdToMicros(amount);
  // R6 M-8: every reason Save is disabled is said next to its field (shown once something was typed there)
  const errors = spendErrors({ day, channel, utm, amount, micros });
  const valid = Object.keys(errors).length === 0;
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · CHANNEL_SPEND_SET"
      title="Enter a day's channel spend"
      confirmLabel="Save spend →"
      ready={valid}
      initialFocus={() => dayRef.current}
      run={(key) =>
        api.post<{
          created: boolean;
          day: string;
          channel: string;
          utm_source: string;
          spend_usd_micros: number;
        }>(
          apiPath`/api/v1/admin/economics/channel-spend`,
          { day, channel, utm_source: utm, spend_usd_micros: micros ?? 0 },
          { idempotencyKey: key },
        )
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'spend'] });
        onClose();
        showToast(
          `CHANNEL SPEND ${r.created ? 'ENTERED' : 'CORRECTED'} (admin_audit_log)`,
          `${r.day} · ${r.channel} · ${r.utm_source}: ${usdMicros(r.spend_usd_micros)}.`,
        );
      }}
    >
      <p class="slab-hint">
        One figure per day, channel and UTM source; entering it again corrects it in place. A day in the
        future is refused. CB-03 (paid channel CAC ceiling) reads it; the old and new figure are written to
        admin_audit_log.
      </p>
      <div class={styles.form}>
        <Field id="spendDay" label="DAY (UTC)" error={day === '' ? undefined : errors.day}>
          <input
            ref={dayRef}
            id="spendDay"
            {...describedBy('spendDay', day === '' ? undefined : errors.day)}
            type="date"
            class={`filter-select ${styles.input}`}
            value={day}
            onInput={(e) => setDay(e.currentTarget.value)}
          />
        </Field>
        <Field id="spendAmount" label="SPEND (USD)" error={amount === '' ? undefined : errors.amount}>
          <input
            id="spendAmount"
            {...describedBy('spendAmount', amount === '' ? undefined : errors.amount)}
            class={`filter-select ${styles.input}`}
            inputMode="decimal"
            autoComplete="off"
            value={amount}
            onInput={(e) => setAmount(e.currentTarget.value)}
          />
        </Field>
        <Field
          id="spendChannel"
          label="CHANNEL (a–z, 0–9, _)"
          error={channel === '' ? undefined : errors.channel}
        >
          <input
            id="spendChannel"
            {...describedBy('spendChannel', channel === '' ? undefined : errors.channel)}
            class={`filter-select ${styles.input}`}
            autoComplete="off"
            maxLength={16}
            value={channel}
            onInput={(e) => setChannel(e.currentTarget.value.toLowerCase())}
          />
        </Field>
        <Field id="spendUtm" label="UTM SOURCE" error={utm === '' ? undefined : errors.utm}>
          <input
            id="spendUtm"
            {...describedBy('spendUtm', utm === '' ? undefined : errors.utm)}
            class={`filter-select ${styles.input}`}
            autoComplete="off"
            maxLength={32}
            value={utm}
            onInput={(e) => setUtm(e.currentTarget.value.toLowerCase())}
          />
        </Field>
      </div>
      {valid ? null : (
        <p class="slab-hint" data-testid="spend-needed" role="status">
          Save stays disabled until every field is valid:{' '}
          {(['day', 'amount', 'channel', 'utm'] as const)
            .filter((k) => errors[k] !== undefined)
            .map((k) => ({ day: 'day', amount: 'spend', channel: 'channel', utm: 'UTM source' })[k])
            .join(', ')}
          .
        </p>
      )}
      {valid && micros !== null ? (
        <div class="grad-summary-strip mono" data-testid="spend-preview">
          <span>
            WILL RECORD {usdMicros(micros)} ({String(micros)} µUSD)
          </span>
          <span>
            {day} · {channel} · {utm}
          </span>
        </div>
      ) : null}
    </ConfirmModal>
  );
}

/** The channel-spend form's rules (the contract's `ChannelSpendInput`), each in words. */
export function spendErrors(f: {
  readonly day: string;
  readonly channel: string;
  readonly utm: string;
  readonly amount: string;
  readonly micros: number | null;
}): Partial<Record<'day' | 'channel' | 'utm' | 'amount', string>> {
  return {
    ...(/^\d{4}-\d{2}-\d{2}$/.test(f.day) ? {} : { day: 'Choose the day (YYYY-MM-DD).' }),
    ...(CHANNEL_SHAPE.test(f.channel) && f.channel.length >= 2 && f.channel.length <= 16
      ? {}
      : { channel: 'A channel is 2–16 characters: a–z, 0–9 and _, starting with a letter.' }),
    ...(UTM_SHAPE.test(f.utm) && f.utm.length <= 32
      ? {}
      : { utm: 'A UTM source is up to 32 characters: a–z, 0–9, _ . and -.' }),
    ...(f.micros !== null
      ? {}
      : {
          amount:
            'Type dollars with a dot for cents (e.g. 750.00): digits only, no comma, sign or exponent, at most 6 decimals.',
        }),
  };
}
