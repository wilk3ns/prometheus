import { apiPath } from '@prometheus/api-client';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/preact-query';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { useMe } from '../../caps';
import { showToast } from '../../toast';
import { describedBy, Field, SignedText, StepUpModal, useDialogSubject, visibleText } from '../../ui/actions';
import { shortId, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Drawer } from '../../ui/overlays';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import { staffReasonError } from '../m2/data';
import {
  CANON_ROLES,
  auditQuery,
  canonical,
  permissionsQuery,
  sameRoles,
  type AuditEntry,
  type PermissionRow,
  type Role,
} from './governance-data';

// ---- audit log ---------------------------------------------------------------------------------------------------------------------
/**
 * The immutable `admin_audit_log` (docs/08 Module 6): newest first, cursor pages, each row's before/after in the mockup's drawer. The search
 * and the export docs/08 names have no route yet (CONTRACT_GAP): they show, disabled. A Finance role reads the money actions only (the server's
 * scope, not a client filter).
 */
export function AuditLog() {
  const pages = useInfiniteQuery(auditQuery);
  const [openId, setOpenId] = useState<number | null>(null);
  const all = pages.data?.pages.flatMap((p) => p.entries) ?? [];
  const opened = all.find((e) => e.id === openId);
  return (
    <section class="editorial-slab" aria-labelledby="m6AuditTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">APPEND-ONLY &middot; EVERY HUMAN ACTION &middot; NEWEST FIRST</div>
          <h2 class="slab-title" id="m6AuditTitle">
            Immutable Audit Log
          </h2>
        </div>
        <div class="slab-header-right">
          <input
            class="filter-select"
            disabled
            aria-label="Search the audit log (not available yet)"
            title="Not available yet: the ops-api has no audit search"
            placeholder="Search (not available yet)"
          />
          <button
            type="button"
            class="btn-neutral btn-xs"
            disabled
            title="Not available yet: the ops-api has no audit export"
          >
            Export
          </button>
        </div>
      </div>
      {pages.isPending ? (
        <Loading what="the audit log" />
      ) : pages.isError ? (
        <OpsProblem error={pages.error} onRetry={() => void pages.refetch()} />
      ) : all.length === 0 ? (
        <Note testId="audit-empty">No audit entry is part of your role&rsquo;s view yet.</Note>
      ) : (
        <>
          <TableScroll label="Audit entries">
            <table class="swiss-table swiss-table--compact" data-testid="audit-table">
              <caption class={styles.srOnly}>Audit entries</caption>
              <thead>
                <tr>
                  <th scope="col">WHEN</th>
                  <th scope="col">ROLE</th>
                  <th scope="col">ADMIN</th>
                  <th scope="col">ACTION</th>
                  <th scope="col">TARGET</th>
                  <th scope="col">REASON</th>
                  <th scope="col">
                    <span class={styles.srOnly}>Details</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {all.map((e) => (
                  <tr key={e.id}>
                    <td class={`mono ${styles.nowrap}`}>{utc(e.created_at)}</td>
                    <td class="mono">{e.admin_role ?? 'SYSTEM'}</td>
                    <td class="mono" title={e.admin_user_id ?? undefined}>
                      {shortId(e.admin_user_id)}
                    </td>
                    <td class="mono">{e.action}</td>
                    <td class={`mono ${styles.wrap}`}>
                      {e.target_type} {e.target_id}
                    </td>
                    <td class={styles.wrap}>{e.reason ?? '—'}</td>
                    <td>
                      <button type="button" class="link-btn mono" onClick={() => setOpenId(e.id)}>
                        Before/after<span class={styles.srOnly}> of entry {String(e.id)}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
          {pages.hasNextPage ? (
            <button
              type="button"
              class="link-btn mono"
              disabled={pages.isFetchingNextPage}
              onClick={() => void pages.fetchNextPage()}
            >
              {pages.isFetchingNextPage ? 'Loading…' : 'Load older entries'}
            </button>
          ) : null}
        </>
      )}
      <Drawer
        open={opened !== undefined}
        onClose={() => setOpenId(null)}
        kicker={
          opened === undefined
            ? 'AUDIT ENTRY'
            : `#${String(opened.id)} · ${opened.event_uuid.slice(0, 8)} · ${utc(opened.created_at)}`
        }
        title={opened?.action ?? 'Audit entry'}
        footer={null}
      >
        {opened === undefined ? null : <AuditDetail entry={opened} />}
      </Drawer>
    </section>
  );
}

function AuditDetail({ entry: e }: { readonly entry: AuditEntry }) {
  return (
    <>
      <div class="drawer-kpi-row">
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">ROLE</div>
          <div class="drawer-kpi-val mono">{e.admin_role ?? 'SYSTEM'}</div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">TARGET</div>
          <div class={`drawer-kpi-val mono ${styles.wrap}`}>{e.target_type}</div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">ADMIN</div>
          <div class="drawer-kpi-val mono">{shortId(e.admin_user_id)}</div>
        </div>
      </div>
      <p class="slab-hint">
        Target <span class="mono">{e.target_id}</span>. Reason: {e.reason ?? '—'}
      </p>
      <div class="json-diff-grid">
        <div>
          <div class="drawer-section-title mono">BEFORE</div>
          <pre class="json-pane mono">{JSON.stringify(e.before, null, 2)}</pre>
        </div>
        <div>
          <div class="drawer-section-title mono">AFTER</div>
          <pre class="json-pane mono">{JSON.stringify(e.after, null, 2)}</pre>
        </div>
      </div>
    </>
  );
}

// ---- roles & permissions -----------------------------------------------------------------------------------------------------------
/**
 * The founder-adjustable permission table (architect RBAC-CONFIGURABLE; docs/08 "Role Management": SUPER_ADMIN only, lock L6). Each
 * capability's live roles against its seed and its ceiling; a change is the ROLE_PERMISSION_SET step-up over the canonical role set and the
 * version it was read at (a stale version is refused); a reset to the seed is ROLE_PERMISSIONS_RESET over the table's epoch. What each role SEES
 * of a capability is fixed in code and listed, never adjustable here.
 */
export function Roles() {
  const { caps } = useMe();
  const table = useQuery(permissionsQuery);
  const edit = useDialogSubject<PermissionRow>();
  const reset = useDialogSubject<number>();
  const canSet = caps.has('ROLE_PERMISSION_SET');
  return (
    <section class="editorial-slab" aria-labelledby="m6RolesTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">
            ops.role_permission &middot; EPOCH {table.data === undefined ? '…' : String(table.data.epoch)}{' '}
            &middot; SUPER_ADMIN ONLY
          </div>
          <h2 class="slab-title" id="m6RolesTitle">
            Roles &amp; Permissions
          </h2>
        </div>
        {caps.has('ROLE_PERMISSIONS_RESET') && table.data !== undefined ? (
          <div class="slab-header-right">
            <button type="button" class="btn-neutral btn-xs" onClick={() => reset.show(table.data.epoch)}>
              Reset all to the docs/08 seed…
            </button>
          </div>
        ) : null}
      </div>
      <p class="slab-hint">
        &#10003; holds it &middot; &#9675; may be granted &middot; &mdash; outside its ceiling (a lock).
        SUPER_ADMIN is in every set (L4). A change takes effect on the next request of that role.
      </p>
      {table.isPending ? (
        <Loading what="the permission table" />
      ) : table.isError ? (
        <OpsProblem error={table.error} onRetry={() => void table.refetch()} />
      ) : (
        <TableScroll label="Capabilities by role">
          <table class="swiss-table swiss-table--compact" data-testid="roles-table">
            <caption class={styles.srOnly}>Capabilities by role</caption>
            <thead>
              <tr>
                <th scope="col">CAPABILITY</th>
                {CANON_ROLES.map((r) => (
                  <th key={r} scope="col">
                    {r.replaceAll('_', ' ')}
                  </th>
                ))}
                <th scope="col">LOCKS</th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {table.data.capabilities.map((c) => (
                <tr key={c.capability} data-capability={c.capability}>
                  <th scope="row">
                    <span class="mono">{c.capability}</span>
                    {sameRoles(c.roles, c.default_roles) ? null : (
                      <span class="semantic-pill semantic-pill--amber mono"> CHANGED</span>
                    )}
                  </th>
                  {CANON_ROLES.map((r) => {
                    const has = c.roles.includes(r);
                    const may = c.ceiling.includes(r);
                    return (
                      <td
                        key={r}
                        class="mono"
                        title={has ? `${r} holds it` : may ? `${r} may be granted it` : `outside the ceiling`}
                      >
                        {has ? '✓' : may ? '○' : '—'}
                        <span class={styles.srOnly}>
                          {has ? ' holds' : may ? ' may be granted' : ' locked out'}
                        </span>
                      </td>
                    );
                  })}
                  <td class="mono">{c.locks.length === 0 ? '—' : c.locks.join(' ')}</td>
                  <td>
                    {canSet && c.ceiling.length > 1 ? (
                      <button type="button" class="btn-neutral btn-xs" onClick={() => edit.show(c)}>
                        Edit…<span class={styles.srOnly}> {c.capability}</span>
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
      {edit.subject === null ? null : (
        <RoleEditModal key={edit.key} open={edit.open} row={edit.subject} onClose={edit.hide} />
      )}
      {reset.subject === null ? null : (
        <ResetModal key={reset.key} open={reset.open} epoch={reset.subject} onClose={reset.hide} />
      )}
    </section>
  );
}

function ReasonField({
  id,
  value,
  onInput,
  error,
  inputRef,
}: {
  readonly id: string;
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly error: string | null;
  readonly inputRef: { current: HTMLInputElement | null };
}) {
  return (
    <Field id={id} label="MANDATORY AUDIT REASON (MIN 3 CHARS)" error={error}>
      <input
        ref={inputRef}
        id={id}
        class={`filter-select ${styles.input}`}
        autoComplete="off"
        maxLength={500}
        value={value}
        onInput={(e) => onInput(e.currentTarget.value)}
        {...describedBy(id, error)}
      />
    </Field>
  );
}

function RoleEditModal({
  open,
  row,
  onClose,
}: {
  readonly open: boolean;
  readonly row: PermissionRow;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [picked, setPicked] = useState<ReadonlySet<Role>>(new Set(row.roles));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="ROLE_PERMISSION_SET"
      title={`Change who holds ${row.capability}`}
      verb="change →"
      initialFocus={() => first.current}
      form={
        <>
          <fieldset class="form-field">
            <legend class="mono form-label">ROLES (CEILING: {row.ceiling.join(', ')})</legend>
            {CANON_ROLES.map((r, i) => (
              <label key={r} class={styles.check}>
                <input
                  {...(i === 0 ? { ref: first } : {})}
                  type="checkbox"
                  checked={r === 'SUPER_ADMIN' || picked.has(r)}
                  disabled={r === 'SUPER_ADMIN' || !row.ceiling.includes(r)}
                  onChange={(e) => {
                    const next = new Set(picked);
                    if (e.currentTarget.checked) next.add(r);
                    else next.delete(r);
                    setPicked(next);
                  }}
                />
                <span class="mono">{r}</span>
                {r === 'SUPER_ADMIN'
                  ? ' (always, L4)'
                  : row.ceiling.includes(r)
                    ? ''
                    : ' (outside the ceiling)'}
              </label>
            ))}
            {rolesError === null ? null : (
              <div class="form-error mono" role="alert">
                {rolesError}
              </div>
            )}
          </fieldset>
          <ReasonField
            id="roleReason"
            value={reason}
            onInput={setReason}
            error={error}
            inputRef={reasonRef}
          />
        </>
      }
      build={() => {
        const roles = canonical(picked);
        const e = staffReasonError(reason);
        setError(e);
        const same = sameRoles(roles, canonical(row.roles));
        setRolesError(same ? 'These are the roles it already has.' : null);
        if (e !== null || same) return null;
        return { capability: row.capability, roles, expected_version: row.version, reason: reason.trim() };
      }}
      effect={(p) =>
        `${p.capability} is held by ${p.roles.join(', ')} from the next request of each role (version ${String(p.expected_version)} → ${String(p.expected_version + 1)}). A SYSTEM ticket and an admin_audit_log row record the change.`
      }
      renderers={{
        capability: (v) => <span class="mono">{visibleText(v)}</span>,
        roles: (v) => <span class="mono">{v.join(', ')}</span>,
        expected_version: (v) => <span class="mono">{String(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.put<{ capability: string; roles: readonly string[]; version: number }>(
          apiPath`/api/v1/admin/role-permissions/${row.capability}`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'roles'] });
        await queryClient.invalidateQueries({ queryKey: ['inbox'] });
        onClose();
        showToast(
          'PERMISSION CHANGED (admin_audit_log)',
          `${r.capability}: ${r.roles.join(', ')} (version ${String(r.version)}).`,
        );
      }}
    />
  );
}

function ResetModal({
  open,
  epoch,
  onClose,
}: {
  readonly open: boolean;
  readonly epoch: number;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="ROLE_PERMISSIONS_RESET"
      title="Reset every capability to the docs/08 seed"
      verb="reset →"
      initialFocus={() => ref.current}
      form={<ReasonField id="resetReason" value={reason} onInput={setReason} error={error} inputRef={ref} />}
      build={() => {
        const e = staffReasonError(reason);
        setError(e);
        return e === null ? { expected_epoch: epoch, reason: reason.trim() } : null;
      }}
      effect={(p) =>
        `Every capability returns to the roles of the docs/08 seed (table epoch ${String(p.expected_epoch)}). Each changed capability raises a SYSTEM ticket; the reset is written to admin_audit_log.`
      }
      renderers={{
        expected_epoch: (v) => <span class="mono">{String(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ epoch: number; changed: readonly { capability: string }[] }>(
          apiPath`/api/v1/admin/role-permissions/reset`,
          envelope,
          {
            idempotencyKey: key,
          },
        )
      }
      onDone={async (r) => {
        await queryClient.invalidateQueries({ queryKey: ['m6', 'roles'] });
        onClose();
        showToast(
          'PERMISSIONS RESET (admin_audit_log)',
          `${String(r.changed.length)} capability(ies) returned to the seed.`,
        );
      }}
    />
  );
}
