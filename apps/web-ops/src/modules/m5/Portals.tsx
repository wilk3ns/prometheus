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
 * Module 5 — Portal health (docs/08 Module 5 as narrowed by ENG-T7 §1.1/§2: guided submission & official URL health), designed in the
 * mockup's language. The ops-api serves the counts per portal type; Stage 6 completion velocity and broken official source_url flags have
 * no server side yet and say "not measured" (C-20). The co-pilot era's mode switcher, pre-fill rates and DOM errors were dropped and are
 * not offered.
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
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </section>

        {/* ENG-T7 §2 Module 5 (guided submission & official URL health); the Mode A/B/C switcher, pre-fill rates and DOM errors were dropped
            with the co-pilot (ENG-T7 §1.1) and are not offered */}
        <div class={styles.split}>
          <section class="editorial-slab" aria-labelledby="m5VelocityTitle">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">ENG-T7 §2 MODULE 5 &middot; GUIDED SUBMISSION</div>
                <h2 class="slab-title" id="m5VelocityTitle">
                  Stage 6 completion velocity
                </h2>
              </div>
            </div>
            <NotMeasured what="The time from the submission pack to the recorded submission, per portal" />
          </section>
          <section class="editorial-slab" aria-labelledby="m5UrlTitle">
            <div class="slab-header slab-header--compact">
              <div>
                <div class="slab-kicker mono">ENG-T7 §2 MODULE 5 &middot; OFFICIAL URL HEALTH</div>
                <h2 class="slab-title" id="m5UrlTitle">
                  Broken official source_url flags
                </h2>
              </div>
            </div>
            <NotMeasured what="Official source links that no longer answer" />
          </section>
        </div>
      </div>
    </section>
  );
}
