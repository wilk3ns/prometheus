import { apiPath } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { StepUpModal, useDialogSubject, visibleText } from '../../ui/actions';
import { age, eur, int, shortId } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import { api } from '../../api';
import { pendingRefundsQuery, type PendingRefund, type RefundApproved } from './money';

/**
 * The refund approval queue (docs/08 "Refunds / Credits"; ENG-T6 TC-21): oldest first, ids, category, amount and age only (no PII). Approving
 * is the `REFUND_APPROVE` step-up over `{amount_eur_cents, group_key, request_id}`, exactly the JCS the SQL recomputes. Who may approve what
 * (role, ceiling, four-eyes) is decided by the database; its refusal is shown in words (`ROLE`, `CAP_EXCEEDED`, `IS_CREATOR`).
 */
export function Refunds() {
  const { caps } = useMe();
  const queue = useQuery(pendingRefundsQuery);
  const approve = useDialogSubject<PendingRefund>();
  const canApprove = caps.has('REFUND_APPROVE');
  return (
    <section class="editorial-slab" aria-labelledby="m6RefundsTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">PENDING_APPROVAL &middot; OLDEST FIRST &middot; NO PII</div>
          <h2 class="slab-title" id="m6RefundsTitle">
            Refund Approval Queue
          </h2>
        </div>
        <div class="slab-header-right">
          <span class="meta-pill mono">
            {canApprove ? 'YOU MAY APPROVE (CEILING ON THE SERVER)' : 'READ-ONLY LEDGER'}
          </span>
        </div>
      </div>
      <p class="slab-hint">
        A system-created refund always waits here (lock L5). A staff refund waits when it is above its
        creator&rsquo;s ceiling or the creator&rsquo;s role may only request; its creator can never approve it
        (four-eyes).
      </p>
      {queue.isPending ? (
        <Loading what="the refund queue" />
      ) : queue.isError ? (
        <OpsProblem error={queue.error} onRetry={() => void queue.refetch()} />
      ) : queue.data.requests.length === 0 ? (
        <Note testId="refunds-empty">No refund waits for approval.</Note>
      ) : (
        <TableScroll label="Refund requests waiting for approval">
          <table class="swiss-table" data-testid="refunds-table">
            <caption class={styles.srOnly}>Refund requests waiting for approval</caption>
            <thead>
              <tr>
                <th scope="col">REQUEST</th>
                <th scope="col">CATEGORY</th>
                <th scope="col">GROUP</th>
                <th scope="col" class="num">
                  AMOUNT
                </th>
                <th scope="col" class="num">
                  LEGS
                </th>
                <th scope="col" class="num">
                  WAITING
                </th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {queue.data.requests.map((r) => (
                <tr key={r.id} data-request={r.id}>
                  <th scope="row" class="mono" title={r.id}>
                    {shortId(r.id)}
                  </th>
                  <td class="mono">{r.category}</td>
                  <td class={`mono ${styles.wrap}`}>{r.group_key}</td>
                  <td class="num">{r.amount_eur_cents === null ? 'Full' : eur(r.amount_eur_cents)}</td>
                  <td class="num">{int(r.legs)}</td>
                  <td class={`num${r.age_seconds > 86_400 ? ' exit-warn' : ''}`}>{age(r.age_seconds)}</td>
                  <td>
                    {canApprove ? (
                      <button type="button" class="btn-neutral btn-xs" onClick={() => approve.show(r)}>
                        Approve…<span class={styles.srOnly}> {shortId(r.id)}</span>
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {approve.subject === null ? null : (
        <ApproveModal
          key={approve.key}
          open={approve.open}
          request={approve.subject}
          onClose={approve.hide}
        />
      )}
    </section>
  );
}

function ApproveModal({
  open,
  request,
  onClose,
}: {
  readonly open: boolean;
  readonly request: PendingRefund;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="REFUND_APPROVE"
      title={`Approve refund ${shortId(request.id)}`}
      verb="approve →"
      build={() => ({
        request_id: request.id,
        group_key: request.group_key,
        amount_eur_cents: request.amount_eur_cents,
      })}
      effect={(p) =>
        `Releases ${p.amount_eur_cents === null ? 'the full refundable amount' : eur(p.amount_eur_cents)} of ${request.category} (${String(request.legs)} leg${request.legs === 1 ? '' : 's'}) to the payment provider. A refund cannot be taken back. The database checks your role, your ceiling and that you did not create the request; the approval is written to admin_audit_log.`
      }
      renderers={{
        request_id: (v) => <span class="mono">{visibleText(v)}</span>,
        group_key: (v) => <span class="mono">{visibleText(v)}</span>,
        amount_eur_cents: (v) =>
          v === null ? 'null (the full refundable amount)' : `${String(v)} (${eur(v)})`,
      }}
      send={(envelope, key) =>
        api.post<RefundApproved>(apiPath`/api/v1/admin/refund-requests/${request.id}/approve`, envelope, {
          idempotencyKey: key,
        })
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6'] });
        await queryClient.invalidateQueries({ queryKey: ['inbox'] });
        onClose();
        showToast(
          r.newly_approved > 0 ? 'REFUND APPROVED (admin_audit_log)' : 'ALREADY APPROVED (admin_audit_log)',
          r.newly_approved > 0
            ? `${String(r.newly_approved)} of ${String(r.legs)} leg(s) released for ${shortId(r.request_id)}.`
            : `${shortId(r.request_id)} was already approved; nothing new was released.`,
        );
      }}
    />
  );
}
