import { apiPath } from '@prometheus/api-client';
import { useQueryClient } from '@tanstack/preact-query';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { Field, StepUpModal, describedBy, useDialogSubject } from '../../ui/actions';
import { eur, isUuid, newId, parseEurToCents, shortId } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Note, TableScroll } from '../../ui/states';
import { staffReasonError } from '../m2/data';
import {
  MANUAL_REFUND_REASON_CODES,
  QUEUED_REASON,
  REASON_LABEL,
  refundAmountError,
  type ManualRefundReasonCode,
  type ManualRefundResult,
} from './money';

type OrderAction = 'refund' | 'sibling' | 'redact';

/**
 * Order actions (docs/08 Modules 2 and 6): a manual refund request (`MANUAL_REFUND_REQUEST`), the Baku sibling-card hold release
 * (`SIBLING_CARD_OVERRIDE`, security/01 §3.2) and the order PII redaction (`ORDER_PII_REDACT`), each a step-up bound to ONE order. The ops-api
 * has no order read yet (CONTRACT_GAP): the operator names the order by its id (from a ticket, a refund group or the support thread); the
 * server answers 404 for an unknown one.
 */
export function Orders() {
  const { caps } = useMe();
  const [orderText, setOrderText] = useState('');
  const [touched, setTouched] = useState(false);
  const action = useDialogSubject<{ readonly order: string; readonly kind: OrderAction }>();
  const [last, setLast] = useState<ManualRefundResult | null>(null);
  const orderId = orderText.trim().toLowerCase();
  const [tail, setTail] = useState('');
  const valid = isUuid(orderId);
  // R5a/R6 M-10 interim guard (until the builder's order read, C-12, shows the order itself): an action on a TYPED order id needs its last
  // four characters typed again, so an id pasted from the wrong ticket is caught before anything is reviewed
  const confirmed = valid && tail.trim().toLowerCase() === orderId.slice(-4);
  const orderError = touched && !valid ? 'An order id is a UUID (8-4-4-4-12 hexadecimal).' : null;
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
      <div class={styles.form}>
        <Field id="orderId" label="ORDER ID" error={orderError}>
          <input
            id="orderId"
            class={`filter-select ${styles.input}`}
            value={orderText}
            autoComplete="off"
            spellcheck={false}
            placeholder="0190a0a0-0000-7000-8000-000000000000"
            onInput={(e) => setOrderText(e.currentTarget.value)}
            onBlur={() => setTouched(true)}
            {...describedBy('orderId', orderError)}
          />
        </Field>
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
            Not available yet: the ops-api has no order read. Paste the id from the ticket or the refund
            group.
          </span>
        </div>
      </div>
      {mine.length === 0 ? (
        <Note>No order action is part of your role.</Note>
      ) : (
        <TableScroll label="Actions on the order">
          <table class="swiss-table">
            <caption class={styles.srOnly}>Actions on the order</caption>
            <tbody>
              {mine.map((o) => (
                <tr key={o.kind}>
                  <th scope="row">
                    <button
                      type="button"
                      class="btn-neutral btn-xs"
                      disabled={!confirmed}
                      onClick={() => action.show({ order: orderId, kind: o.kind })}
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
        request_id: (v) => <span class="mono">{v}</span>,
        order_id: (v) => <span class="mono">{v}</span>,
        amount_eur_cents: (v) => `${String(v)} (${eur(v)})`,
        reason_code: (v) => <span class="mono">{v}</span>,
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
      renderers={{ order_id: (v) => <span class="mono">{v}</span>, reason: (v) => v }}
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
      renderers={{ order_id: (v) => <span class="mono">{v}</span>, reason: (v) => v }}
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
