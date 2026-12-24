import { apiPath } from '@prometheus/api-client';
import type { AdminOrdersResponse } from '@prometheus/contracts';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { describedBy, Field, SignedText, StepUpModal, useDialogSubject, visibleText } from '../../ui/actions';
import { eur, isUuid, newId, parseEurToCents, shortId } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Loading, Note, ProblemNote, TableScroll } from '../../ui/states';
import { staffReasonError } from '../m2/data';
import {
  MANUAL_REFUND_REASON_CODES,
  QUEUED_REASON,
  REASON_LABEL,
  refundAmountError,
  type ManualRefundReasonCode,
  type ManualRefundResult,
} from './money';

/** One order of the C-12 read. */
type AdminOrder = AdminOrdersResponse['orders'][number];

type OrderAction = 'refund' | 'sibling' | 'redact';

const ORDER_REF = /^[A-Za-z0-9-]{4,32}$/;

/** What the operator typed: an order id (UUID) or an order reference; `null` when it is neither. */
export function orderLookupOf(text: string): { readonly by: 'id' | 'ref'; readonly value: string } | null {
  const t = text.trim();
  if (isUuid(t.toLowerCase())) return { by: 'id', value: t.toLowerCase() };
  return ORDER_REF.test(t) ? { by: 'ref', value: t } : null;
}

/** C-12 `GET /api/v1/admin/orders` (exactly one of id | ref | applicant_id | status; REFUND_LEDGER_READ). */
const orderQuery = (lookup: { readonly by: 'id' | 'ref'; readonly value: string }) => ({
  queryKey: ['m6', 'order', lookup.by, lookup.value] as const,
  queryFn: ({ signal }: { readonly signal: AbortSignal }) =>
    api.get<AdminOrdersResponse>(
      lookup.by === 'id'
        ? apiPath`/api/v1/admin/orders?id=${lookup.value}&limit=${2}`
        : apiPath`/api/v1/admin/orders?ref=${lookup.value}&limit=${2}`,
      { signal },
    ),
  staleTime: 0,
});

/**
 * Order actions (docs/08 Modules 2 and 6): a manual refund request (`MANUAL_REFUND_REQUEST`), the Baku sibling-card hold release
 * (`SIBLING_CARD_OVERRIDE`, security/01 §3.2) and the order PII redaction (`ORDER_PII_REDACT`), each a step-up bound to ONE order.
 * R6 M-10 / C-12: the operator looks the order up by its id or reference and the server's order is SHOWN (reference, status, amounts,
 * student, items); every action is bound to that shown order, never to a typed id. A role without the order read (REFUND_LEDGER_READ;
 * by default STUDENT_SUPPORT holds the refund request without it) keeps the interim guard: the id typed in full and its last four
 * characters typed again (UPSTREAM: the order read for the refund role).
 */
export function Orders() {
  const { caps } = useMe();
  const canRead = caps.has('REFUND_LEDGER_READ');
  const [orderText, setOrderText] = useState('');
  const [touched, setTouched] = useState(false);
  const [lookup, setLookup] = useState<{ readonly by: 'id' | 'ref'; readonly value: string } | null>(null);
  const action = useDialogSubject<{ readonly order: string; readonly kind: OrderAction }>();
  const [last, setLast] = useState<ManualRefundResult | null>(null);
  const [tail, setTail] = useState('');
  const typed = orderLookupOf(orderText);
  const found = useQuery({
    ...orderQuery(lookup ?? { by: 'id', value: '' }),
    enabled: canRead && lookup !== null,
  });
  const orders = lookup === null ? null : (found.data?.orders ?? null);
  const shown = orders !== null && orders.length === 1 ? (orders[0] ?? null) : null;
  // the interim guard of a role without the order read: a full UUID, its last four characters typed again
  const blindId = !canRead && typed?.by === 'id' ? typed.value : null;
  const blindOk = blindId !== null && tail.trim().toLowerCase() === blindId.slice(-4);
  const target = canRead ? (shown?.id ?? null) : blindOk ? blindId : null;
  const orderError =
    touched && typed === null
      ? canRead
        ? 'An order id (UUID) or an order reference (4–32 letters, digits or hyphens).'
        : 'An order id is a UUID (8-4-4-4-12 hexadecimal).'
      : null;
  const offers: readonly {
    readonly kind: OrderAction;
    readonly cap: string;
    readonly label: string;
    readonly hint: string;
  }[] = [
    {
      kind: 'refund',
      cap: 'MANUAL_REFUND_REQUEST',
      label: 'Request refund…',
      hint: 'Opens a refund of up to €1,000.00 on this order. It is approved by your own passkey when your role and ceiling allow it; otherwise it waits in the approval queue.',
    },
    {
      kind: 'sibling',
      cap: 'SIBLING_CARD_OVERRIDE',
      label: 'Release sibling hold…',
      hint: 'Releases an order held because a second passport paid with the same card this season (fewer than 3 overrides per card and season).',
    },
    {
      kind: 'redact',
      cap: 'ORDER_PII_REDACT',
      label: 'Redact order PII…',
      hint: 'Removes the personal data held on this order. It cannot be undone.',
    },
  ];
  const mine = offers.filter((o) => caps.has(o.cap));
  const submit = (event: Event): void => {
    event.preventDefault();
    setTouched(true);
    if (canRead && typed !== null) setLookup(typed);
  };
  return (
    <section class="editorial-slab" aria-labelledby="m6OrdersTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">STEP-UP PER ORDER &middot; ADMIN_AUDIT_LOG</div>
          <h2 class="slab-title" id="m6OrdersTitle">
            Order Actions
          </h2>
        </div>
      </div>
      <form class={styles.form} onSubmit={submit} aria-label="Find the order">
        <Field id="orderId" label={canRead ? 'ORDER ID OR REFERENCE' : 'ORDER ID'} error={orderError}>
          <input
            id="orderId"
            class={`filter-select ${styles.input}`}
            value={orderText}
            autoComplete="off"
            spellcheck={false}
            placeholder={canRead ? 'PRM-7Q2K or 0190a0a0-…' : '0190a0a0-0000-7000-8000-000000000000'}
            onInput={(e) => {
              setOrderText(e.currentTarget.value);
              // a changed id is a different order: nothing shown stays actionable
              setLookup(null);
            }}
            onBlur={() => setTouched(true)}
            {...describedBy('orderId', orderError)}
          />
        </Field>
        {canRead ? (
          <div class="form-field">
            <span class="mono form-label" aria-hidden="true">
              &nbsp;
            </span>
            <button type="submit" class="btn-neutral btn-xs" disabled={typed === null}>
              Look up order
            </button>
          </div>
        ) : (
          <>
            <Field id="orderTail" label="RETYPE THE LAST 4 CHARACTERS OF THE ORDER ID">
              <input
                id="orderTail"
                class={`filter-select ${styles.input}`}
                autoComplete="off"
                spellcheck={false}
                maxLength={4}
                value={tail}
                onInput={(e) => setTail(e.currentTarget.value)}
              />
            </Field>
            <div class="form-field">
              <span class="mono form-label">ORDER LOOKUP</span>
              <span class="slab-hint">
                Your role cannot read orders (REFUND_LEDGER_READ), so the order cannot be shown here. Paste
                the id from the ticket or the refund group and retype its last four characters.
              </span>
            </div>
          </>
        )}
      </form>
      {canRead && lookup !== null ? (
        found.isPending ? (
          <Loading what="the order" />
        ) : found.isError ? (
          <ProblemNote error={found.error} onRetry={() => void found.refetch()} />
        ) : orders === null || orders.length === 0 ? (
          <Note>No order has this {lookup.by === 'id' ? 'id' : 'reference'}.</Note>
        ) : orders.length > 1 ? (
          <Note>More than one order answers this reference: look it up by its id.</Note>
        ) : shown === null ? null : (
          <OrderCard order={shown} />
        )
      ) : null}
      {mine.length === 0 ? (
        <Note>No order action is part of your role.</Note>
      ) : (
        <TableScroll label="Actions on the order">
          <table class="swiss-table">
            <caption class={styles.srOnly}>
              {target === null
                ? 'Actions on the order (look an order up first)'
                : `Actions on order ${shortId(target)}`}
            </caption>
            <tbody>
              {mine.map((o) => (
                <tr key={o.kind}>
                  <th scope="row">
                    <button
                      type="button"
                      class="btn-neutral btn-xs"
                      disabled={target === null}
                      onClick={() => {
                        if (target !== null) action.show({ order: target, kind: o.kind });
                      }}
                    >
                      {o.label}
                    </button>
                  </th>
                  <td class="slab-hint">{o.hint}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {last === null ? null : (
        <div class="cohort-note-bar" role="status" data-testid="refund-answer">
          <span>
            Refund <span class="mono">{shortId(last.request_id)}</span>:{' '}
            <strong class="mono">{last.status}</strong>
            {last.queued_reason === undefined ? null : <> &mdash; {QUEUED_REASON[last.queued_reason]}</>}
            {last.created ? null : ' (the same request again: nothing new was opened)'}
          </span>
        </div>
      )}
      {action.subject === null ? null : action.subject.kind === 'refund' ? (
        <RefundModal
          key={action.key}
          open={action.open}
          orderId={action.subject.order}
          onClose={action.hide}
          onAnswer={setLast}
        />
      ) : action.subject.kind === 'sibling' ? (
        <SiblingModal
          key={action.key}
          open={action.open}
          orderId={action.subject.order}
          onClose={action.hide}
        />
      ) : (
        <RedactOrderModal
          key={action.key}
          open={action.open}
          orderId={action.subject.order}
          onClose={action.hide}
        />
      )}
    </section>
  );
}

/** A close reason as the server names it; the one whose name does not say what happened is explained. */
const closeReason = (code: string): string =>
  code === 'MINOR_REATTEST' ? 'MINOR_REATTEST: a profile correction made the student a minor' : code;

/** The server's order (C-12), shown before any action on it: what the operator is about to act on. */
function OrderCard({ order }: { readonly order: AdminOrder }) {
  const refunded = order.items.reduce((sum, item) => sum + item.refunded_eur_cents, 0);
  const facts: readonly (readonly [string, string])[] = [
    ['Reference', order.order_ref],
    ['Order id', order.id],
    [
      'Status',
      order.close_reason === null ? order.status : `${order.status} (${closeReason(order.close_reason)})`,
    ],
    [
      'Kind',
      order.paid_by_role === null ? order.order_kind : `${order.order_kind} · paid by ${order.paid_by_role}`,
    ],
    ['Student', order.applicant_id === null ? '—' : shortId(order.applicant_id)],
    ['Gross (VAT incl.)', `${eur(order.gross_eur_cents)} (VAT ${eur(order.vat_eur_cents)})`],
    ['Refunded', eur(refunded)],
    ['Programmes', String(order.items.length)],
    ['Created', order.created_at.slice(0, 16).replace('T', ' ')],
    ['Paid', order.paid_at === null ? 'not paid' : order.paid_at.slice(0, 16).replace('T', ' ')],
  ];
  return (
    <div
      class="locked-surfaces-box"
      data-testid="order-shown"
      role="region"
      aria-label={`Order ${order.order_ref}`}
    >
      <div class="locked-box-head mono">
        <span>THE ORDER THE ACTIONS BELOW APPLY TO</span>
      </div>
      <dl class={styles.payload}>
        {facts.map(([key, value]) => (
          <div key={key}>
            <dt class={styles.factKey}>{key}</dt>
            <dd class="mono">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function RefundModal({
  open,
  orderId,
  onClose,
  onAnswer,
}: {
  readonly open: boolean;
  readonly orderId: string;
  readonly onClose: () => void;
  readonly onAnswer: (r: ManualRefundResult) => void;
}) {
  const queryClient = useQueryClient();
  const amountRef = useRef<HTMLInputElement>(null);
  // the request id names the refund before it is signed (the SQL recomputes the payload) and makes a retry of THIS opening idempotent
  const [requestId] = useState(newId);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState<ManualRefundReasonCode | ''>('');
  const [errors, setErrors] = useState<{ amount?: string; reason?: string }>({});
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="MANUAL_REFUND_REQUEST"
      title={`Request a refund on order ${shortId(orderId)}`}
      verb="request refund →"
      initialFocus={() => amountRef.current}
      form={
        <div class={styles.form}>
          <Field id="refundAmount" label="AMOUNT (EUR)" error={errors.amount}>
            <input
              ref={amountRef}
              id="refundAmount"
              class={`filter-select ${styles.input}`}
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              onInput={(e) => setAmount(e.currentTarget.value)}
              {...describedBy('refundAmount', errors.amount)}
            />
          </Field>
          <Field id="refundReason" label="REASON CODE" error={errors.reason}>
            <select
              id="refundReason"
              class="filter-select"
              value={reason}
              onChange={(e) => setReason(e.currentTarget.value as ManualRefundReasonCode | '')}
              {...describedBy('refundReason', errors.reason)}
            >
              <option value="">Choose a reason…</option>
              {MANUAL_REFUND_REASON_CODES.map((c) => (
                <option key={c} value={c}>
                  {c} — {REASON_LABEL[c]}
                </option>
              ))}
            </select>
          </Field>
        </div>
      }
      build={() => {
        const cents = parseEurToCents(amount);
        const amountError = refundAmountError(cents);
        const next = {
          ...(amountError === null ? {} : { amount: amountError }),
          ...(reason === '' ? { reason: 'Choose the reason code.' } : {}),
        };
        setErrors(next);
        if (cents === null || amountError !== null || reason === '') return null;
        return { request_id: requestId, order_id: orderId, amount_eur_cents: cents, reason_code: reason };
      }}
      effect={(p) =>
        `Opens refund request ${shortId(p.request_id)} of ${eur(p.amount_eur_cents)} on order ${shortId(p.order_id)} (${p.reason_code}). If your role holds REFUND_APPROVE and the amount is within your ceiling, your passkey also approves it and the money is released; otherwise it waits for an approver. Written to admin_audit_log.`
      }
      renderers={{
        request_id: (v) => <span class="mono">{visibleText(v)}</span>,
        order_id: (v) => <span class="mono">{visibleText(v)}</span>,
        amount_eur_cents: (v) => `${String(v)} (${eur(v)})`,
        reason_code: (v) => <span class="mono">{visibleText(v)}</span>,
      }}
      send={(envelope, key) =>
        api.post<ManualRefundResult>(apiPath`/api/v1/admin/orders/${orderId}/refund`, envelope, {
          idempotencyKey: key,
        })
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6'] });
        onAnswer(r);
        onClose();
        showToast(
          `REFUND ${r.status} (admin_audit_log)`,
          r.status === 'APPROVED'
            ? 'Approved by your passkey; the refund is released.'
            : 'Queued for an approver.',
        );
      }}
    />
  );
}

function ReasonArea({
  id,
  min,
  value,
  onInput,
  error,
  inputRef,
}: {
  readonly id: string;
  readonly min: number;
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly error: string | undefined;
  readonly inputRef: { current: HTMLInputElement | null };
}) {
  return (
    <Field id={id} label={`MANDATORY AUDIT REASON (MIN ${String(min)} CHARS)`} error={error}>
      <input
        ref={inputRef}
        id={id}
        class={`filter-select ${styles.input}`}
        maxLength={500}
        autoComplete="off"
        value={value}
        onInput={(e) => onInput(e.currentTarget.value)}
        {...describedBy(id, error)}
      />
    </Field>
  );
}

function SiblingModal({
  open,
  orderId,
  onClose,
}: {
  readonly open: boolean;
  readonly orderId: string;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="SIBLING_CARD_OVERRIDE"
      title={`Release the sibling hold of order ${shortId(orderId)}`}
      verb="release →"
      initialFocus={() => ref.current}
      form={
        <ReasonArea
          id="siblingReason"
          min={20}
          value={reason}
          onInput={setReason}
          error={error}
          inputRef={ref}
        />
      }
      build={() => {
        const t = reason.trim();
        const e =
          t.length < 20
            ? 'Please enter at least 20 characters of reason.'
            : (staffReasonError(t) ?? undefined);
        setError(e);
        return e === undefined ? { order_id: orderId, reason: t } : null;
      }}
      effect={() =>
        'The order is released from the sibling-card hold (HELD_SIBLING_REVIEW). The override counts toward this card’s limit per season and is written to admin_audit_log.'
      }
      renderers={{
        order_id: (v) => <span class="mono">{visibleText(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ order_id: string; released: number }>(
          apiPath`/api/v1/admin/orders/${orderId}/resolve-sibling-hold`,
          envelope,
          {
            idempotencyKey: key,
          },
        )
      }
      onDone={(r) => {
        onClose();
        showToast(
          'SIBLING HOLD RELEASED (admin_audit_log)',
          `Order ${shortId(r.order_id)}: ${String(r.released)} released.`,
        );
      }}
    />
  );
}

function RedactOrderModal({
  open,
  orderId,
  onClose,
}: {
  readonly open: boolean;
  readonly orderId: string;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="ORDER_PII_REDACT"
      title={`Redact the PII of order ${shortId(orderId)}`}
      verb="redact →"
      initialFocus={() => ref.current}
      form={
        <ReasonArea
          id="redactOrderReason"
          min={10}
          value={reason}
          onInput={setReason}
          error={error}
          inputRef={ref}
        />
      }
      build={() => {
        const t = reason.trim();
        const e = t.length < 10 ? 'Please enter at least 10 characters of reason.' : undefined;
        setError(e);
        return e === undefined ? { order_id: orderId, reason: t } : null;
      }}
      effect={() =>
        'The personal data held on this order is removed for good. The redaction and your reason are written to admin_audit_log.'
      }
      renderers={{
        order_id: (v) => <span class="mono">{visibleText(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ order_id: string; redacted: number }>(
          apiPath`/api/v1/admin/orders/${orderId}/pii-redact`,
          envelope,
          {
            idempotencyKey: key,
          },
        )
      }
      onDone={(r) => {
        onClose();
        showToast(
          'ORDER PII REDACTED (admin_audit_log)',
          `Order ${shortId(r.order_id)}: ${String(r.redacted)} record(s) redacted.`,
        );
      }}
    />
  );
}
