import { useQuery } from '@tanstack/preact-query';
import { eur, shortId, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import { applicantOrdersQuery } from './data';

/** The student's orders (docs/08 Module 3; ENG-T8 H-11), read-only: the money actions stay in Module 6. Every figure is the server's. */
export function OrdersTab({ applicantId }: { readonly applicantId: string }) {
  const list = useQuery(applicantOrdersQuery(applicantId));
  return (
    <section class="editorial-slab" aria-labelledby="m3OrdersTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">BOUGHT, PAID, REFUNDED &middot; EVERY READ IS AUDITED</div>
          <h2 class="slab-title" id="m3OrdersTitle">
            Orders
          </h2>
        </div>
      </div>
      {list.isPending ? (
        <Loading what="the orders" />
      ) : list.isError ? (
        <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.orders.length === 0 ? (
        <Note testId="applicant-orders-empty">This student has no order.</Note>
      ) : (
        <TableScroll label="Orders of the student">
          <table class="swiss-table" data-testid="applicant-orders">
            <caption class={styles.srOnly}>Orders of the student</caption>
            <thead>
              <tr>
                <th scope="col">ORDER</th>
                <th scope="col">STATUS</th>
                <th scope="col">PROGRAMMES</th>
                <th scope="col" class="num">
                  GROSS
                </th>
                <th scope="col" class="num">
                  PAID
                </th>
                <th scope="col" class="num">
                  REFUNDABLE
                </th>
                <th scope="col">REFUNDS</th>
              </tr>
            </thead>
            <tbody>
              {list.data.orders.map((o) => (
                <tr key={o.id} data-order={o.id}>
                  <th scope="row" class="mono" title={o.id}>
                    {o.ref}
                    <span class="hook-sub">
                      {shortId(o.id)} &middot; {utc(o.created_at)}
                    </span>
                  </th>
                  <td class="mono">
                    {o.status}
                    <span class="hook-sub">{o.paid_at === null ? 'not paid' : `paid ${utc(o.paid_at)}`}</span>
                  </td>
                  <td>
                    {o.items.map((i) => (
                      <span key={i.id} class="hook-sub">
                        {i.programme_name}, {i.university_name} (<span class="mono">{i.status}</span>)
                      </span>
                    ))}
                  </td>
                  <td class="num">{eur(o.gross_cents)}</td>
                  <td class="num">{eur(o.paid_cents)}</td>
                  <td class="num">{eur(o.refundable_cents)}</td>
                  <td>
                    {o.refunds.length === 0
                      ? '—'
                      : o.refunds.map((r) => (
                          <span key={`${r.kind}-${r.created_at}`} class="hook-sub mono">
                            {eur(r.amount_cents)} {r.kind} &middot; {r.status} &middot;{' '}
                            {utc(r.settled_at ?? r.created_at)}
                          </span>
                        ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </section>
  );
}
