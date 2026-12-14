import { useInfiniteQuery } from '@tanstack/preact-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'preact/hooks';
import { Field, describedBy } from '../../ui/actions';
import { int, idTail, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import {
  APPLICANT_STATUSES,
  applicantsQuery,
  searchError,
  type ApplicantStatus,
  type DirectoryFilter,
} from './data';

const STATUS_LABEL: Readonly<Record<ApplicantStatus | 'ANY', string>> = {
  ANY: 'All',
  PROFILE_INCOMPLETE: 'Profile incomplete',
  INTAKE_IN_PROGRESS: 'Intake',
  PROFILE_READY: 'Profile ready',
  ACTIVE_APPLICANT: 'Active',
  OFFBOARDED: 'Offboarded',
};

export const APPLICANT_TONE: Readonly<Record<string, string>> = {
  PROFILE_INCOMPLETE: 'neutral',
  INTAKE_IN_PROGRESS: 'cobalt',
  PROFILE_READY: 'cobalt',
  ACTIVE_APPLICANT: 'emerald',
  OFFBOARDED: 'neutral',
};

/**
 * Module 3 entry: the student directory (docs/08 Module 3 "searching any student ... opens a unified workspace"), designed in the mockup's
 * language. Every identity in it is the SERVER's mask; the search is a lookup the server allows (an id, an exact e-mail, a name prefix of 3+:
 * no substring scan) and is held in component memory only (never in the URL, never kept after the screen). Every page read is an audited
 * row on the server (`APPLICANT_DIRECTORY_SEARCHED`, the query's digest, never its text).
 */
export function Directory() {
  const [text, setText] = useState('');
  const [touched, setTouched] = useState(false);
  const [filter, setFilter] = useState<DirectoryFilter>({ kind: 'ALL', status: 'ANY' });
  const list = useInfiniteQuery(applicantsQuery(filter));
  const error = touched ? searchError(text) : null;
  const rows = list.data?.pages.flatMap((p) => p.applicants) ?? [];
  const searching = filter.kind === 'SEARCH';

  const submit = (e: Event) => {
    e.preventDefault();
    setTouched(true);
    if (searchError(text) !== null) return;
    setFilter({ kind: 'SEARCH', q: text.trim() });
  };
  const clear = () => {
    setText('');
    setTouched(false);
    setFilter({ kind: 'ALL', status: 'ANY' });
  };

  return (
    <section class="module-view is-active" id="viewModule3" aria-label="Module 3: Student 360">
      <div class="filter-ribbon" role="region" aria-label="Directory filters">
        <div class="filter-controls">
          <div class="filter-group">
            <span class="filter-label mono" id="m3StatusLabel">
              STATUS
            </span>
            <div class="seg-group" role="group" aria-labelledby="m3StatusLabel">
              {(['ANY', ...APPLICANT_STATUSES] as const).map((s) => {
                const active = !searching && filter.status === s;
                return (
                  <button
                    key={s}
                    type="button"
                    class={`seg-btn${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => {
                      setText('');
                      setTouched(false);
                      setFilter({ kind: 'ALL', status: s });
                    }}
                  >
                    {STATUS_LABEL[s]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <span class="compliance-stamp mono">
          <span class="status-dot status-dot--emerald" aria-hidden="true" />
          MASKED BY DEFAULT &middot; EVERY READ AUDITED
        </span>
      </div>

      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">
              MODULE 03 &middot; STUDENT 360° &amp; MANUAL STEERING &middot; DOCS/08
            </div>
            <h1 class="module-title">Student 360°</h1>
          </div>
          <div class="module-head-meta">
            <span class="meta-pill mono">PII MASKED &middot; BREAK-GLASS 300 S</span>
          </div>
        </div>

        <section class="editorial-slab" aria-labelledby="m3SearchTitle">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">ID &middot; EXACT E-MAIL &middot; NAME PREFIX (3+)</div>
              <h2 class="slab-title" id="m3SearchTitle">
                Find a student
              </h2>
            </div>
          </div>
          <form class={styles.searchRow} onSubmit={submit} role="search" aria-label="Find a student">
            <Field id="m3Search" label="APPLICANT ID, E-MAIL OR NAME" error={error}>
              <input
                id="m3Search"
                type="search"
                class={`filter-select ${styles.input}`}
                value={text}
                maxLength={64}
                autoComplete="off"
                spellcheck={false}
                onInput={(e) => setText(e.currentTarget.value)}
                {...describedBy('m3Search', error)}
              />
            </Field>
            <div class={styles.actions}>
              <button type="submit" class="btn-ink btn-sm">
                Search
              </button>
              {searching ? (
                <button type="button" class="btn-neutral btn-sm" onClick={clear}>
                  Clear
                </button>
              ) : null}
            </div>
          </form>
          <p class="slab-hint">
            Phone numbers and @unimailbox.eu addresses are not searchable yet (the ops-api looks up an id, an
            exact e-mail or the start of a name). A search is never written to the log in clear: the server
            keeps a keyed digest of it.
          </p>
        </section>

        <section class="editorial-slab" aria-labelledby="m3ListTitle">
          <div class="slab-header">
            <div>
              <div class="slab-kicker mono">
                {searching ? 'SEARCH RESULT' : 'NEWEST FIRST'} &middot; MASKED IDENTITIES
              </div>
              <h2 class="slab-title" id="m3ListTitle">
                Students
              </h2>
            </div>
            <div class="slab-header-right">
              <span class="meta-pill mono">
                {list.data === undefined ? '…' : `${String(rows.length)} SHOWN`}
              </span>
            </div>
          </div>
          {list.isPending ? (
            <Loading what="the students" />
          ) : list.isError ? (
            <OpsProblem error={list.error} onRetry={() => void list.refetch()} />
          ) : rows.length === 0 ? (
            <Note testId="directory-empty">
              {searching ? 'No student matches this search.' : 'No student in this status.'}
            </Note>
          ) : (
            <>
              <TableScroll label="Students, masked">
                <table class="swiss-table" data-testid="directory-table">
                  <caption class={styles.srOnly}>Students, masked identities</caption>
                  <thead>
                    <tr>
                      <th scope="col">NAME</th>
                      <th scope="col">E-MAIL</th>
                      <th scope="col">STATUS</th>
                      <th scope="col">CITIZEN / RESIDENT</th>
                      <th scope="col">LANG</th>
                      <th scope="col" class="num">
                        APPS
                      </th>
                      <th scope="col">CREATED</th>
                      <th scope="col">
                        <span class={styles.srOnly}>Open</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((a) => (
                      <tr key={a.applicant_id} data-applicant={a.applicant_id}>
                        <td class="mono">{a.name ?? '—'}</td>
                        <td class={`mono ${styles.wrap}`}>{a.email}</td>
                        <td>
                          <span
                            class={`semantic-pill semantic-pill--${APPLICANT_TONE[a.status] ?? 'neutral'} mono`}
                          >
                            {a.status}
                          </span>
                        </td>
                        <td class="mono">
                          {a.citizenship_country ?? '—'} / {a.residence_country ?? '—'}
                        </td>
                        <td class="mono">{a.preferred_language.toUpperCase()}</td>
                        <td class="num">{int(a.applications_count)}</td>
                        <td class={`mono ${styles.nowrap}`}>{utc(a.created_at)}</td>
                        <td>
                          <Link
                            to="/m3/$applicantId"
                            params={{ applicantId: a.applicant_id }}
                            className="link-btn mono"
                          >
                            Open 360°<span class={styles.srOnly}> of student {idTail(a.applicant_id)}</span>
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
              {list.hasNextPage ? (
                <div class={styles.actions}>
                  <button
                    type="button"
                    class="btn-neutral btn-xs"
                    disabled={list.isFetchingNextPage}
                    onClick={() => void list.fetchNextPage()}
                  >
                    {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
    </section>
  );
}
