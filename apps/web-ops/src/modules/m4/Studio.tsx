import { useInfiniteQuery, useQuery } from '@tanstack/preact-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'preact/hooks';
import { useMe } from '../../caps';
import { useDialogSubject } from '../../ui/actions';
import { int, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Drawer } from '../../ui/overlays';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, NotMeasured, TableScroll } from '../../ui/states';
import {
  AllowlistModal,
  DisplayNamesModal,
  HumanEditModal,
  QuarantineModal,
  ReleaseModal,
  SchemaDecisionModal,
  SeasonalBuildModal,
  TargetModal,
  TriggerModal,
} from './actions';
import {
  WIKI_LAYERS,
  allowlistQuery,
  filedRequests,
  nodeQuery,
  nodesQuery,
  proposalsQuery,
  quarantinesQuery,
  requestStatus,
  runsQuery,
  targetsQuery,
  updateRequest,
  type AllowlistHost,
  type CrawlTarget,
  type NodeDetail,
  type NodeFilter,
  type QuarantineRow,
  type SchemaProposal,
} from './data';

/** The sub-areas of Module 4 in tab order, each with the capability that opens it (the ops-api re-checks every request). */
export const M4_AREAS = [
  { id: 'nodes', label: 'Nodes & History', opensWith: 'WIKI_STUDIO_READ' },
  { id: 'quarantines', label: 'Quarantine Resolver', opensWith: 'WIKI_STUDIO_READ' },
  { id: 'proposals', label: 'Schema Proposals', opensWith: 'WIKI_STUDIO_READ' },
  { id: 'crawler', label: 'Crawler, Seeds & Allowlist', opensWith: 'WIKI_CRAWLER_READ' },
  { id: 'requests', label: 'My Requests', opensWith: 'WIKI_STUDIO_READ' },
] as const;
export type M4AreaId = (typeof M4_AREAS)[number]['id'];
export const isM4Area = (s: string): s is M4AreaId => M4_AREAS.some((a) => a.id === s);
export const firstM4Area = (caps: ReadonlySet<string>): M4AreaId | null =>
  M4_AREAS.find((a) => caps.has(a.opensWith))?.id ?? null;

const STATUS_TONE: Readonly<Record<string, string>> = {
  QUEUED: 'cobalt',
  APPLIED: 'emerald',
  NOOP_ALREADY: 'neutral',
  SUCCEEDED: 'emerald',
  RUNNING: 'cobalt',
  FAILED: 'crimson',
  PAUSED: 'amber',
  PROPOSED: 'amber',
  ACCEPTED: 'emerald',
  REJECTED: 'neutral',
};
const tone = (s: string): string => STATUS_TONE[s] ?? (s.startsWith('REJECTED') ? 'crimson' : 'neutral');
const Pill = ({ s }: { readonly s: string }) => (
  <span class={`semantic-pill semantic-pill--${tone(s)} mono`}>{s}</span>
);

/**
 * Module 4 — Knowledge Wiki Studio (docs/08 Module 4), designed in the mockup's language (the mockup draws no Wiki screen): the module head,
 * the inner tabs as sub-areas with URLs, Swiss tables, the 620px drawer for a node. The back-office PROPOSES; the wiki-curator, the single
 * writer (docs/03), decides every change: each action files a signed request and its outcome is read back by id.
 */
export function Studio({ area }: { readonly area: M4AreaId }) {
  const { caps } = useMe();
  const entry = M4_AREAS.find((a) => a.id === area);
  const tabs = M4_AREAS.filter((a) => caps.has(a.opensWith));
  return (
    <section class="module-view is-active" id="viewModule4" aria-label="Module 4: Knowledge Wiki Studio">
      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">
              MODULE 04 &middot; KNOWLEDGE WIKI STUDIO &middot; SINGLE-WRITER CURATOR
            </div>
            <h1 class="module-title">Knowledge Wiki Studio</h1>
          </div>
          <div class="module-head-meta">
            <span class="meta-pill mono">PROPOSE &rarr; CURATOR DECIDES &middot; admin_audit_log</span>
          </div>
        </div>
        <nav class={`inner-tabs ${styles.tabs}`} aria-label="Wiki Studio">
          {tabs.map((a) => (
            <Link
              key={a.id}
              to="/m4/$area"
              params={{ area: a.id }}
              className={`inner-tab${a.id === area ? ' is-active' : ''}`}
              aria-current={a.id === area ? 'page' : undefined}
            >
              {a.label}
            </Link>
          ))}
        </nav>
        {entry === undefined || !caps.has(entry.opensWith) ? (
          <Note testId="forbidden">This part of the Wiki Studio is not part of your role.</Note>
        ) : area === 'nodes' ? (
          <Nodes caps={caps} />
        ) : area === 'quarantines' ? (
          <Quarantines caps={caps} />
        ) : area === 'proposals' ? (
          <Proposals caps={caps} />
        ) : area === 'crawler' ? (
          <Crawler caps={caps} />
        ) : (
          <Requests />
        )}
      </div>
    </section>
  );
}

function Nodes({ caps }: { readonly caps: ReadonlySet<string> }) {
  const [layer, setLayer] = useState<NodeFilter['layer']>('ALL');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const list = useInfiniteQuery(nodesQuery({ layer, q }));
  const [open, setOpen] = useState<{ readonly layer: string; readonly key: string } | null>(null);
  const rows = list.data?.pages.flatMap((p) => p.nodes) ?? [];
  const qError =
    text.trim() !== '' && text.trim().length < 2 ? 'A search needs at least 2 characters.' : null;
  return (
    <>
      <section class="editorial-slab" aria-labelledby="m4NodesTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">LATEST REVISION OF EACH NODE &middot; BY LAYER AND KEY</div>
            <h2 class="slab-title" id="m4NodesTitle">
              Wiki nodes
            </h2>
          </div>
          <div class="slab-header-right">
            <span class="meta-pill mono">
              {list.data === undefined ? '…' : `${String(rows.length)} SHOWN`}
            </span>
          </div>
        </div>
        <div class={styles.searchRow}>
          <div class={styles.actions}>
            <label class="mono form-label" for="m4Layer">
              LAYER
            </label>
            <select
              id="m4Layer"
              class="filter-select"
              value={layer}
              onChange={(e) => setLayer(e.currentTarget.value as NodeFilter['layer'])}
            >
              <option value="ALL">All layers</option>
              {WIKI_LAYERS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <form
            class={styles.actions}
            role="search"
            aria-label="Find a node"
            onSubmit={(e) => {
              e.preventDefault();
              if (qError === null) setQ(text.trim());
            }}
          >
            <label class="mono form-label" for="m4Q">
              NODE KEY CONTAINS
            </label>
            <input
              id="m4Q"
              type="search"
              class={`filter-select ${styles.input}`}
              maxLength={100}
              autoComplete="off"
              value={text}
              onInput={(e) => setText(e.currentTarget.value)}
              aria-invalid={qError === null ? undefined : true}
              aria-describedby={qError === null ? undefined : 'm4QError'}
            />
            <button type="submit" class="btn-ink btn-xs">
              Search
            </button>
          </form>
        </div>
        {qError === null ? null : (
          <div class="form-error mono" id="m4QError" role="alert">
            {qError}
          </div>
        )}
        {list.isPending ? (
          <Loading what="the Wiki nodes" />
        ) : list.isError ? (
          <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
        ) : rows.length === 0 ? (
          <Note testId="nodes-empty">No node matches.</Note>
        ) : (
          <>
            <TableScroll label="Wiki nodes">
              <table class="swiss-table" data-testid="nodes-table">
                <caption class={styles.srOnly}>Wiki nodes, latest revision</caption>
                <thead>
                  <tr>
                    <th scope="col">LAYER</th>
                    <th scope="col">NODE KEY</th>
                    <th scope="col" class="num">
                      VERSION
                    </th>
                    <th scope="col">DEPTH</th>
                    <th scope="col">ACTOR</th>
                    <th scope="col">UPDATED</th>
                    <th scope="col">
                      <span class={styles.srOnly}>Open</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((n) => (
                    <tr key={`${n.layer}/${n.node_key}`}>
                      <td class="mono">{n.layer}</td>
                      <td class={`mono ${styles.wrap}`}>{n.node_key}</td>
                      <td class="num">{int(n.version)}</td>
                      <td>{n.verification_depth === null ? '—' : <Pill s={n.verification_depth} />}</td>
                      <td class="mono">{n.actor}</td>
                      <td class={`mono ${styles.nowrap}`}>{utc(n.updated_at)}</td>
                      <td>
                        <button
                          type="button"
                          class="link-btn mono"
                          onClick={() => setOpen({ layer: n.layer, key: n.node_key })}
                        >
                          Open<span class={styles.srOnly}> {n.node_key}</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
            {list.hasNextPage ? (
              <button
                type="button"
                class="btn-neutral btn-xs"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
              </button>
            ) : null}
          </>
        )}
      </section>
      <NodeDrawer node={open} onClose={() => setOpen(null)} caps={caps} />
    </>
  );
}

type NodeAction = 'edit' | 'quarantine' | 'names';

function NodeDrawer({
  node,
  onClose,
  caps,
}: {
  readonly node: { readonly layer: string; readonly key: string } | null;
  readonly onClose: () => void;
  readonly caps: ReadonlySet<string>;
}) {
  const detail = useQuery({ ...nodeQuery(node?.layer ?? '', node?.key ?? ''), enabled: node !== null });
  const action = useDialogSubject<{ readonly node: NodeDetail; readonly kind: NodeAction }>();
  const d = detail.data;
  return (
    <>
      <Drawer
        open={node !== null}
        onClose={onClose}
        kicker={
          node === null ? 'WIKI NODE' : `${node.layer} · VERSION ${d === undefined ? '…' : String(d.version)}`
        }
        title={node?.key ?? 'Wiki node'}
        footer={
          d === undefined ? null : (
            <div class="drawer-footer-left">
              {caps.has('WIKI_HUMAN_EDIT') ? (
                <button
                  type="button"
                  class="btn-ink btn-xs"
                  onClick={() => action.show({ node: d, kind: 'edit' })}
                >
                  Edit a field…
                </button>
              ) : null}
              {caps.has('WIKI_DISPLAY_NAMES_EDIT') && d.layer === 'UNIVERSITY' ? (
                <button
                  type="button"
                  class="btn-neutral btn-xs"
                  onClick={() => action.show({ node: d, kind: 'names' })}
                >
                  Display names…
                </button>
              ) : null}
              {caps.has('WIKI_MANUAL_QUARANTINE') && d.quarantine_reason_code === null ? (
                <button
                  type="button"
                  class="btn-neutral btn-xs"
                  onClick={() => action.show({ node: d, kind: 'quarantine' })}
                >
                  Quarantine…
                </button>
              ) : null}
              <button
                type="button"
                class="btn-neutral btn-xs"
                disabled
                title="Not available yet: the ops-api has no rollback request"
              >
                Roll back
              </button>
              {caps.has('WIKI_HUMAN_EDIT') ? null : (
                <span class="muted-xs mono">READ-ONLY FOR YOUR ROLE</span>
              )}
            </div>
          )
        }
      >
        {node === null ? null : detail.isPending ? (
          <Loading what="the node" />
        ) : detail.isError ? (
          <OpsProblem error={detail.error} onRetry={() => void detail.refetch()} />
        ) : (
          <NodeBody d={detail.data} />
        )}
      </Drawer>
      {action.subject === null ? null : action.subject.kind === 'edit' ? (
        <HumanEditModal
          key={action.key}
          open={action.open}
          node={action.subject.node}
          onClose={action.hide}
        />
      ) : action.subject.kind === 'names' ? (
        <DisplayNamesModal
          key={action.key}
          open={action.open}
          node={action.subject.node}
          onClose={action.hide}
        />
      ) : (
        <QuarantineModal
          key={action.key}
          open={action.open}
          node={action.subject.node}
          onClose={action.hide}
        />
      )}
    </>
  );
}

function NodeBody({ d }: { readonly d: NodeDetail }) {
  return (
    <>
      <div class="drawer-kpi-row">
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">VERSION</div>
          <div class="drawer-kpi-val mono">{int(d.version)}</div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">QUARANTINE</div>
          <div class={`drawer-kpi-val mono${d.quarantine_reason_code === null ? '' : ' exit-high'}`}>
            {d.quarantine_reason_code ?? 'NONE'}
          </div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">LOCKED BY HUMAN</div>
          <div class="drawer-kpi-val mono">{int(d.locked_field_paths.length)}</div>
        </div>
      </div>
      {d.locked_field_paths.length === 0 ? null : (
        <div class="signal-tag-list" data-testid="locked-paths">
          {d.locked_field_paths.map((p) => (
            <span key={p} class="semantic-pill semantic-pill--cobalt mono">
              {p} · LOCKED_BY_HUMAN
            </span>
          ))}
        </div>
      )}
      <div>
        <h3 class="drawer-section-title mono">Fields (latest revision)</h3>
        <pre
          class="json-pane mono"
          data-testid="node-fields"
          tabIndex={0}
          role="region"
          aria-label="Fields of the latest revision"
        >
          {JSON.stringify(d.fields, null, 2)}
        </pre>
      </div>
      {d.quarantine_evidence === null || d.quarantine_evidence === undefined ? null : (
        <div>
          <h3 class="drawer-section-title mono">Quarantine evidence (researcher vs verifier)</h3>
          <pre class="json-pane mono" tabIndex={0} role="region" aria-label="Quarantine evidence">
            {JSON.stringify(d.quarantine_evidence, null, 2)}
          </pre>
        </div>
      )}
      <div>
        <h3 class="drawer-section-title mono">Version history (newest first)</h3>
        <TableScroll label="Version history">
          <table class="swiss-table swiss-table--compact" data-testid="node-history">
            <caption class={styles.srOnly}>Version history of the node</caption>
            <thead>
              <tr>
                <th scope="col" class="num">
                  V
                </th>
                <th scope="col">ACTOR</th>
                <th scope="col">REASON</th>
                <th scope="col">WHEN</th>
              </tr>
            </thead>
            <tbody>
              {d.history.map((h) => (
                <tr key={h.version}>
                  <td class="num">{int(h.version)}</td>
                  <td class="mono">{h.actor}</td>
                  <td class={styles.wrap}>
                    {h.reason}
                    {h.quarantine_reason_code === null ? null : (
                      <span class="mono"> · {h.quarantine_reason_code}</span>
                    )}
                  </td>
                  <td class={`mono ${styles.nowrap}`}>{utc(h.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
        <p class="slab-hint">
          The field-by-field diff of each revision and its citation link are not served yet (only the latest
          fields are).
        </p>
      </div>
    </>
  );
}

function Quarantines({ caps }: { readonly caps: ReadonlySet<string> }) {
  const q = useQuery(quarantinesQuery);
  const release = useDialogSubject<QuarantineRow>();
  return (
    <section class="editorial-slab" aria-labelledby="m4QTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">
            NODES WHOSE LATEST REVISION IS A QUARANTINE &middot; NEWEST FIRST
          </div>
          <h2 class="slab-title" id="m4QTitle">
            Quarantine Resolver
          </h2>
        </div>
      </div>
      {q.isPending ? (
        <Loading what="the quarantines" />
      ) : q.isError ? (
        <OpsProblem error={q.error} onRetry={() => void q.refetch()} />
      ) : q.data.quarantines.length === 0 ? (
        <Note testId="quarantines-empty">No node is quarantined.</Note>
      ) : (
        <TableScroll label="Quarantined nodes">
          <table class="swiss-table" data-testid="quarantines-table">
            <caption class={styles.srOnly}>Quarantined nodes</caption>
            <thead>
              <tr>
                <th scope="col">LAYER</th>
                <th scope="col">NODE KEY</th>
                <th scope="col" class="num">
                  VERSION
                </th>
                <th scope="col">REASON CODE</th>
                <th scope="col">BY</th>
                <th scope="col">SINCE</th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.quarantines.map((r) => (
                <tr key={`${r.layer}/${r.node_key}`}>
                  <td class="mono">{r.layer}</td>
                  <td class={`mono ${styles.wrap}`}>{r.node_key}</td>
                  <td class="num">{int(r.version)}</td>
                  <td class="mono">{r.reason_code}</td>
                  <td class="mono">{r.actor}</td>
                  <td class={`mono ${styles.nowrap}`}>{utc(r.quarantined_at)}</td>
                  <td>
                    {caps.has('WIKI_UNQUARANTINE') ? (
                      <button type="button" class="link-btn mono" onClick={() => release.show(r)}>
                        Release…<span class={styles.srOnly}> {r.node_key}</span>
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      <p class="slab-hint">
        The researcher vs verifier disagreement and the cited source and quote are in each node&rsquo;s drawer
        (Nodes &amp; History). A fix is a field edit; the release asks the curator to serve the node again.
      </p>
      {release.subject === null ? null : (
        <ReleaseModal key={release.key} open={release.open} row={release.subject} onClose={release.hide} />
      )}
    </section>
  );
}

function Proposals({ caps }: { readonly caps: ReadonlySet<string> }) {
  const q = useQuery(proposalsQuery);
  const decide = useDialogSubject<SchemaProposal>();
  return (
    <section class="editorial-slab" aria-labelledby="m4PTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">CATEGORY DISCOVERY QUEUE &middot; PROPOSED FIRST</div>
          <h2 class="slab-title" id="m4PTitle">
            Schema Proposals
          </h2>
        </div>
      </div>
      {q.isPending ? (
        <Loading what="the schema proposals" />
      ) : q.isError ? (
        <OpsProblem error={q.error} onRetry={() => void q.refetch()} />
      ) : q.data.proposals.length === 0 ? (
        <Note testId="proposals-empty">No schema proposal yet.</Note>
      ) : (
        <TableScroll label="Schema proposals">
          <table class="swiss-table" data-testid="proposals-table">
            <caption class={styles.srOnly}>Schema proposals</caption>
            <thead>
              <tr>
                <th scope="col">LAYER</th>
                <th scope="col">FIELD</th>
                <th scope="col">TYPE</th>
                <th scope="col" class="num">
                  DEMAND
                </th>
                <th scope="col" class="num">
                  EVIDENCE
                </th>
                <th scope="col">STATUS</th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.proposals.map((p) => (
                <tr key={p.id}>
                  <td class="mono">{p.layer}</td>
                  <td class="mono">{p.field_path}</td>
                  <td class={`mono ${styles.wrap}`}>
                    {p.proposed_type}
                    {p.proposed_enum === null ? '' : ` (${p.proposed_enum.join(', ')})`}
                  </td>
                  <td class="num">{int(p.occurrences)}</td>
                  <td class="num">{int(p.evidence_count)}</td>
                  <td>
                    <Pill s={p.status} />
                  </td>
                  <td>
                    {p.status === 'PROPOSED' && caps.has('WIKI_SCHEMA_DECISION') ? (
                      <button type="button" class="link-btn mono" onClick={() => decide.show(p)}>
                        Decide…<span class={styles.srOnly}> {p.field_path}</span>
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      <NotMeasured what="Anonymised sample quotes, the AI feasibility assessment and the Keep-as-soft-rerank decision" />
      {decide.subject === null ? null : (
        <SchemaDecisionModal
          key={decide.key}
          open={decide.open}
          proposal={decide.subject}
          onClose={decide.hide}
        />
      )}
    </section>
  );
}

function Crawler({ caps }: { readonly caps: ReadonlySet<string> }) {
  const hosts = useQuery(allowlistQuery);
  const targets = useQuery(targetsQuery);
  const runs = useQuery(runsQuery);
  const host = useDialogSubject<AllowlistHost | 'new'>();
  const target = useDialogSubject<CrawlTarget | 'new'>();
  const trigger = useDialogSubject<CrawlTarget>();
  const build = useDialogSubject<true>();
  return (
    <>
      <section class="editorial-slab" aria-labelledby="m4AllowTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">
              SUPER_ADMIN + WEBAUTHN ONLY &middot; THE CRAWLER&rsquo;S AND THE COUNSELOR&rsquo;S REACH
            </div>
            <h2 class="slab-title" id="m4AllowTitle">
              Official Domain Allowlist
            </h2>
          </div>
          {caps.has('WIKI_ALLOWLIST_UPSERT') ? (
            <button type="button" class="btn-neutral btn-xs" onClick={() => host.show('new')}>
              Add host…
            </button>
          ) : null}
        </div>
        {hosts.isPending ? (
          <Loading what="the allowlist" />
        ) : hosts.isError ? (
          <OpsProblem error={hosts.error} onRetry={() => void hosts.refetch()} />
        ) : hosts.data.hosts.length === 0 ? (
          <Note testId="allowlist-empty">No host is allow-listed yet.</Note>
        ) : (
          <TableScroll label="Allow-listed hosts">
            <table class="swiss-table" data-testid="allowlist-table">
              <caption class={styles.srOnly}>Allow-listed hosts</caption>
              <thead>
                <tr>
                  <th scope="col">HOST</th>
                  <th scope="col">COUNTRY</th>
                  <th scope="col">KIND</th>
                  <th scope="col">SUBDOMAINS</th>
                  <th scope="col">FETCH</th>
                  <th scope="col">STATE</th>
                  <th scope="col">
                    <span class={styles.srOnly}>Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {hosts.data.hosts.map((h) => (
                  <tr key={h.host}>
                    <td class="mono">{h.host}</td>
                    <td class="mono">{h.country_iso2}</td>
                    <td class="mono">{h.org_kind}</td>
                    <td class="mono">{h.allow_subdomains ? 'YES' : 'NO'}</td>
                    <td class="mono">{h.default_fetch_mode}</td>
                    <td>
                      <Pill s={h.active ? 'ACTIVE' : 'DISABLED'} />
                    </td>
                    <td>
                      {caps.has('WIKI_ALLOWLIST_UPSERT') ? (
                        <button type="button" class="link-btn mono" onClick={() => host.show(h)}>
                          Change…<span class={styles.srOnly}> {h.host}</span>
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </section>

      <section class="editorial-slab" aria-labelledby="m4TargetsTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">SEED &amp; CRAWL TARGETS &middot; LATEST SNAPSHOT AND RUN</div>
            <h2 class="slab-title" id="m4TargetsTitle">
              Crawl targets
            </h2>
          </div>
          {caps.has('WIKI_CRAWL_TARGET_UPSERT') ? (
            <button type="button" class="btn-neutral btn-xs" onClick={() => target.show('new')}>
              Add target…
            </button>
          ) : null}
        </div>
        {targets.isPending ? (
          <Loading what="the crawl targets" />
        ) : targets.isError ? (
          <OpsProblem error={targets.error} onRetry={() => void targets.refetch()} />
        ) : targets.data.targets.length === 0 ? (
          <Note testId="targets-empty">No crawl target yet.</Note>
        ) : (
          <TableScroll label="Crawl targets">
            <table class="swiss-table" data-testid="targets-table">
              <caption class={styles.srOnly}>Crawl targets</caption>
              <thead>
                <tr>
                  <th scope="col">TARGET</th>
                  <th scope="col">COUNTRY · HINT</th>
                  <th scope="col" class="num">
                    SEEDS
                  </th>
                  <th scope="col">LAST SNAPSHOT</th>
                  <th scope="col">LAST RUN</th>
                  <th scope="col">STATE</th>
                  <th scope="col">
                    <span class={styles.srOnly}>Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {targets.data.targets.map((t) => (
                  <tr key={t.target_key}>
                    <td class={`mono ${styles.wrap}`}>{t.target_key}</td>
                    <td class="mono">
                      {t.country_iso2} · {t.layer_hint}
                    </td>
                    <td class="num">{int(t.seed_urls.length)}</td>
                    <td class="mono">
                      {t.latest_snapshot === null
                        ? '—'
                        : `${t.latest_snapshot.http_status === null ? '' : `HTTP ${String(t.latest_snapshot.http_status)} `}${t.latest_snapshot.error_code ?? ''}`}
                    </td>
                    <td>{t.latest_run === null ? '—' : <Pill s={t.latest_run.status} />}</td>
                    <td>
                      <Pill s={t.active ? 'ACTIVE' : 'PAUSED'} />
                    </td>
                    <td>
                      <div class={styles.actions}>
                        {caps.has('WIKI_CRAWL_TARGET_UPSERT') ? (
                          <button type="button" class="link-btn mono" onClick={() => target.show(t)}>
                            Change…<span class={styles.srOnly}> {t.target_key}</span>
                          </button>
                        ) : null}
                        {caps.has('WIKI_CRAWL_TRIGGER') && t.active ? (
                          <button type="button" class="link-btn mono" onClick={() => trigger.show(t)}>
                            Crawl now…<span class={styles.srOnly}> {t.target_key}</span>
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

      <section class="editorial-slab" aria-labelledby="m4RunsTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">wiki.crawl_run &middot; LATEST 50</div>
            <h2 class="slab-title" id="m4RunsTitle">
              Crawl runs
            </h2>
          </div>
          <div class="slab-header-right">
            {caps.has('WIKI_SEASONAL_BUILD') ? (
              <button type="button" class="btn-neutral btn-xs" onClick={() => build.show(true)}>
                Seasonal build…
              </button>
            ) : null}
            <span class="muted-xs mono">CRAWLER PAUSE: MODULE 02 FLAGS</span>
          </div>
        </div>
        {runs.isPending ? (
          <Loading what="the crawl runs" />
        ) : runs.isError ? (
          <OpsProblem error={runs.error} onRetry={() => void runs.refetch()} />
        ) : runs.data.runs.length === 0 ? (
          <Note testId="runs-empty">No crawl has run yet.</Note>
        ) : (
          <TableScroll label="Crawl runs">
            <table class="swiss-table swiss-table--compact" data-testid="runs-table">
              <caption class={styles.srOnly}>Crawl runs</caption>
              <thead>
                <tr>
                  <th scope="col">KIND</th>
                  <th scope="col">TARGET / SEASON</th>
                  <th scope="col">MODE</th>
                  <th scope="col">STATUS</th>
                  <th scope="col">COUNTS</th>
                  <th scope="col">STARTED</th>
                  <th scope="col">FINISHED</th>
                </tr>
              </thead>
              <tbody>
                {runs.data.runs.map((r) => (
                  <tr key={r.id}>
                    <td class="mono">{r.run_kind}</td>
                    <td class={`mono ${styles.wrap}`}>
                      {r.target_key ?? `${r.season ?? ''} ${r.country_iso2 ?? ''}`}
                    </td>
                    <td class="mono">{r.mode ?? '—'}</td>
                    <td>
                      <Pill s={r.status} />
                      {r.error_code === null ? null : <span class="mono"> {r.error_code}</span>}
                    </td>
                    <td class={`mono ${styles.wrap}`}>
                      {r.counts === null ? '—' : JSON.stringify(r.counts)}
                    </td>
                    <td class={`mono ${styles.nowrap}`}>{utc(r.started_at)}</td>
                    <td class={`mono ${styles.nowrap}`}>{utc(r.finished_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        )}
      </section>

      {host.subject === null ? null : (
        <AllowlistModal
          key={host.key}
          open={host.open}
          row={host.subject === 'new' ? null : host.subject}
          onClose={host.hide}
        />
      )}
      {target.subject === null ? null : (
        <TargetModal
          key={target.key}
          open={target.open}
          row={target.subject === 'new' ? null : target.subject}
          onClose={target.hide}
        />
      )}
      {trigger.subject === null ? null : (
        <TriggerModal key={trigger.key} open={trigger.open} target={trigger.subject} onClose={trigger.hide} />
      )}
      {build.subject === null ? null : (
        <SeasonalBuildModal key={build.key} open={build.open} onClose={build.hide} />
      )}
    </>
  );
}

function Requests() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const rows = filedRequests.value;
  return (
    <section class="editorial-slab" aria-labelledby="m4RTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">
            FILED IN THIS SESSION &middot; THE CURATOR&rsquo;S OUTCOME BY REQUEST ID
          </div>
          <h2 class="slab-title" id="m4RTitle">
            My Requests
          </h2>
        </div>
      </div>
      {rows.length === 0 ? (
        <Note testId="requests-empty">
          No request filed in this session. A request of an earlier session is in the audit log under its id.
        </Note>
      ) : (
        <TableScroll label="Requests filed in this session">
          <table class="swiss-table" data-testid="requests-table">
            <caption class={styles.srOnly}>Requests filed in this session</caption>
            <thead>
              <tr>
                <th scope="col">KIND</th>
                <th scope="col">SUBJECT</th>
                <th scope="col">FILED</th>
                <th scope="col">CURATOR STATUS</th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.request_id} data-request={r.request_id}>
                  <td class="mono">{r.kind}</td>
                  <td class={`mono ${styles.wrap}`}>{r.subject}</td>
                  <td class={`mono ${styles.nowrap}`}>{utc(r.filed_at)}</td>
                  <td>
                    <Pill s={r.status} />
                    {r.detail_code === null ? null : <span class="mono"> {r.detail_code}</span>}
                  </td>
                  <td>
                    <button
                      type="button"
                      class="link-btn mono"
                      disabled={busy === r.request_id}
                      onClick={() => {
                        setBusy(r.request_id);
                        setError(null);
                        requestStatus(r.request_id)
                          .then(updateRequest)
                          .catch(setError)
                          .finally(() => setBusy(null));
                      }}
                    >
                      Check status
                      <span class={styles.srOnly}>
                        {' '}
                        of {r.kind} {r.subject}
                      </span>
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {error === null ? null : <OpsProblem error={error} />}
    </section>
  );
}
