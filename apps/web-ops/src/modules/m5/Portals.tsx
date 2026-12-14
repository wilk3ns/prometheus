import { apiPath } from '@prometheus/api-client';
import { queryOptions, useQuery } from '@tanstack/preact-query';
import { api } from '../../api';
import { int } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, NotMeasured, TableScroll } from '../../ui/states';

/** `GET /api/v1/admin/portals/health` as `routes-studio.ts` PORTALS_HEALTH serves it: counts per portal type, no student in it. */
export interface PortalHealthRow {
  readonly portal_type: string;
  readonly universities: number;
  readonly active_applications: number;
  readonly ready_to_submit: number;
  readonly submitted: number;
  readonly open_tickets: number;
}

export const portalsQuery = queryOptions({
  queryKey: ['m5', 'portals'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly portals: readonly PortalHealthRow[] }>(apiPath`/api/v1/admin/portals/health`, {
      signal,
    }),
});

/**
 * Module 5 — Portal Adapter Health Board (docs/08 Module 5), designed in the mockup's language. The ops-api serves the counts per portal
 * type; the board's other columns (submission mode, 7-day straight-through rate, last success, DOM error screenshots) and the mode switcher
 * have no server side yet: they keep their place as "not measured" / disabled, never an invented figure.
 */
export function Portals() {
  const q = useQuery(portalsQuery);
  const rows = q.data?.portals ?? [];
  return (
    <section
      class="module-view is-active"
      id="viewModule5"
      aria-label="Module 5: Portal Adapter Health Board"
    >
      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">
              MODULE 05 &middot; PORTAL ADAPTERS &middot; COUNTS ONLY, NO STUDENT DATA
            </div>
            <h1 class="module-title">Portal Adapter Health Board</h1>
          </div>
          <div class="module-head-meta">
            <button
              type="button"
              class="btn-neutral btn-xs"
              disabled={q.isFetching}
              onClick={() => void q.refetch()}
            >
              Refresh
            </button>
          </div>
        </div>

        <section class="editorial-slab" aria-labelledby="m5BoardTitle">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">
                PER PORTAL TYPE &middot; LIVE APPLICATIONS AND OPEN P0/P1 TICKETS
              </div>
              <h2 class="slab-title" id="m5BoardTitle">
                Adapter health
              </h2>
            </div>
            <div class="slab-header-right">
              <span class="meta-pill mono">
                {q.data === undefined ? '…' : `${String(rows.length)} PORTALS`}
              </span>
            </div>
          </div>
          {q.isPending ? (
            <Loading what="the portal board" />
          ) : q.isError ? (
            <OpsProblem error={q.error} onRetry={() => void q.refetch()} />
          ) : rows.length === 0 ? (
            <Note testId="portals-empty">No portal has a university in the catalogue yet.</Note>
          ) : (
            <TableScroll label="Portal adapters">
              <table class="swiss-table" data-testid="portals-table">
                <caption class={styles.srOnly}>Portal adapters and their live counts</caption>
                <thead>
                  <tr>
                    <th scope="col">PORTAL</th>
                    <th scope="col" class="num">
                      UNIVERSITIES
                    </th>
                    <th scope="col" class="num">
                      ACTIVE APPS
                    </th>
                    <th scope="col" class="num">
                      READY TO SUBMIT
                    </th>
                    <th scope="col" class="num">
                      SUBMITTED
                    </th>
                    <th scope="col" class="num">
                      OPEN P0/P1
                    </th>
                    <th scope="col">MODE</th>
                    <th scope="col">7D STRAIGHT-THROUGH</th>
                    <th scope="col">LAST SUCCESS</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.portal_type}>
                      <th scope="row" class="mono">
                        {p.portal_type}
                      </th>
                      <td class="num">{int(p.universities)}</td>
                      <td class="num">{int(p.active_applications)}</td>
                      <td class="num">{int(p.ready_to_submit)}</td>
                      <td class="num">{int(p.submitted)}</td>
                      <td class="num">
                        <span class={p.open_tickets > 0 ? 'exit-high' : undefined}>
                          {int(p.open_tickets)}
                        </span>
                      </td>
                      <td class="cohort-cell--masked">not measured</td>
                      <td class="cohort-cell--masked">not measured</td>
                      <td class="cohort-cell--masked">not measured</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </section>

        <div class={styles.split}>
          <section class="editorial-slab" aria-labelledby="m5ModeTitle">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">OPS_MANAGER / SUPER_ADMIN &middot; MODE A / B / C</div>
                <h2 class="slab-title" id="m5ModeTitle">
                  Mode switcher
                </h2>
              </div>
              <button
                type="button"
                class="btn-neutral btn-xs"
                disabled
                title="Not available yet: the ops-api has no portal mode route."
              >
                Switch mode…
              </button>
            </div>
            <NotMeasured what="The active submission mode of each portal" />
          </section>
          <section class="editorial-slab" aria-labelledby="m5ErrorsTitle">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">RECENT DOM ERRORS &middot; FIELD EDIT HEATMAP</div>
                <h2 class="slab-title" id="m5ErrorsTitle">
                  Adapter errors
                </h2>
              </div>
            </div>
            <NotMeasured what="Recent DOM error screenshots and the field edit heatmap" />
          </section>
        </div>
      </div>
    </section>
  );
}
