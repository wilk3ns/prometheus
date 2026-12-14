import { apiPath } from '@prometheus/api-client';
import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { showToast } from '../../toast';
import { describedBy, Field, SignedText, StepUpModal, visibleText } from '../../ui/actions';
import { int, idTail, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { Drawer } from '../../ui/overlays';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, TableScroll } from '../../ui/states';
import {
  M3_KEY,
  breakGlassReasonError,
  documentQuery,
  secondsLeft,
  type Document360,
  type GrantAnswer,
} from './data';

/**
 * Document break-glass (docs/08 section 4; ENG-T6 section 6 M3): a SUPER_ADMIN or OPS_MANAGER signs a 20+ character reason, the server opens
 * a 300 s grant on ONE document (an Art. 9 health document only for those two roles, lock L3), and only then answers the document read with a
 * short-lived link. The back-office never fetches the bytes: the link opens in its own browsing context (no opener, no referrer), so the file
 * is neither cached by this app nor rendered inside the ops origin; the ops CSP carries no blob host for an in-page frame (UPSTREAM). The
 * answer is dropped when the drawer closes or the grant ends.
 */
export function OpenDocumentModal({
  open,
  doc,
  onClose,
  onGranted,
}: {
  readonly open: boolean;
  readonly doc: Document360;
  readonly onClose: () => void;
  readonly onGranted: (doc: Document360, expiresAt: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="BREAK_GLASS_DOCUMENT"
      title={`Open document ${idTail(doc.id)} (${doc.document_type})`}
      verb="open for 5 minutes →"
      initialFocus={() => ref.current}
      form={
        <>
          <p class="slab-hint">
            Break-glass: the document&rsquo;s content is opened to you for 300 seconds, never extended. Health
            documents (GDPR Art. 9) are for SUPER_ADMIN and OPS_MANAGER only. Your reason, the grant and every
            read are written to admin_audit_log.
          </p>
          <Field id="docReason" label="MANDATORY BREAK-GLASS REASON (MIN 20 CHARS)" error={error}>
            <input
              ref={ref}
              id="docReason"
              class={`filter-select ${styles.input}`}
              maxLength={500}
              autoComplete="off"
              value={reason}
              onInput={(e) => setReason(e.currentTarget.value)}
              {...describedBy('docReason', error)}
            />
          </Field>
        </>
      }
      build={() => {
        const t = reason.trim();
        const e = breakGlassReasonError(t) ?? undefined;
        setError(e);
        return e === undefined ? { document_id: doc.id, reason: t } : null;
      }}
      effect={() =>
        'Opens a 300-second break-glass grant on this one document for you alone; its read link never outlives the grant.'
      }
      renderers={{
        document_id: (v) => <span class="mono">{visibleText(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<GrantAnswer>(apiPath`/api/v1/admin/documents/${doc.id}/break-glass`, envelope, {
          idempotencyKey: key,
        })
      }
      onDone={(g) => {
        onClose();
        onGranted(doc, g.expires_at);
        showToast('BREAK-GLASS GRANT (admin_audit_log)', 'Document opened to you for 5 minutes.');
      }}
    />
  );
}

/**
 * The origins a document read link may point at (R7 N-1): the configured blob store, given at build time (`VITE_DOC_ORIGIN`, comma
 * separated; the local journey build names the local object store). Without one, no link is shown at all (fail closed).
 */
export const docOrigins = (): readonly string[] =>
  ((import.meta.env['VITE_DOC_ORIGIN'] as string | undefined) ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o !== '');

/** A link the back-office may hand to the browser: on a configured blob origin, no user name or password in it; anything else is dropped. */
export function safeDocumentUrl(
  raw: string | null,
  allowed: readonly string[] = docOrigins(),
): string | null {
  if (raw === null) return null;
  try {
    const u = new URL(raw);
    if (u.username !== '' || u.password !== '') return null;
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return allowed.includes(u.origin) ? u.href : null;
  } catch {
    return null;
  }
}

export function DocumentDrawer({
  grant,
  onClose,
}: {
  readonly grant: { readonly doc: Document360; readonly expiresAt: string } | null;
  readonly onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [now, setNow] = useState(() => Date.now());
  const docId = grant?.doc.id ?? null;
  useEffect(() => {
    if (docId === null) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(t);
      // the read link and the facts leave with the drawer
      queryClient.removeQueries({ queryKey: [M3_KEY, 'document', docId] });
    };
  }, [docId, queryClient]);
  const left = grant === null ? 0 : secondsLeft(grant.expiresAt, now);
  return (
    <Drawer
      open={grant !== null}
      onClose={onClose}
      kicker={
        grant === null
          ? 'BREAK-GLASS DOCUMENT'
          : `BREAK-GLASS · ${left > 0 ? `${String(Math.floor(left / 60))}:${String(left % 60).padStart(2, '0')} LEFT` : 'GRANT ENDED'}`
      }
      title={grant === null ? 'Document' : `${grant.doc.document_type} · ${idTail(grant.doc.id)}`}
      footer={
        <div class="drawer-footer-left">
          <button type="button" class="btn-neutral btn-xs" onClick={onClose}>
            Close
          </button>
        </div>
      }
    >
      {grant === null ? null : left === 0 ? (
        <Note testId="grant-ended">
          The 5-minute grant has ended. Open the document again with a new reason.
        </Note>
      ) : (
        <DocumentBody documentId={grant.doc.id} />
      )}
    </Drawer>
  );
}

function DocumentBody({ documentId }: { readonly documentId: string }) {
  const q = useQuery(documentQuery(documentId));
  if (q.isPending) return <Loading what="the document" />;
  if (q.isError) return <OpsProblem error={q.error} />;
  const d = q.data;
  const url = safeDocumentUrl(d.download_url);
  return (
    <>
      <div class="drawer-kpi-row">
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">VERDICT</div>
          <div class="drawer-kpi-val mono">{d.validation_status}</div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">ART. 9 HEALTH</div>
          <div class="drawer-kpi-val mono">{d.art9 ? 'YES' : 'NO'}</div>
        </div>
        <div class="drawer-kpi-box">
          <div class="drawer-kpi-label mono">PADES SIGNATURE</div>
          <div class="drawer-kpi-val mono">{d.pades_present ? 'PRESENT' : 'NONE'}</div>
        </div>
      </div>
      <TableScroll label="Document facts">
        <table class="swiss-table swiss-table--compact">
          <caption class={styles.srOnly}>Document facts</caption>
          <tbody>
            {(
              [
                ['Document', d.document_id],
                ['Applicant', d.applicant_id],
                ['Type', d.document_type],
                ['Reason codes', d.reason_codes.length === 0 ? '—' : d.reason_codes.join(', ')],
                ['Format', d.mime],
                ['Size', `${int(Math.ceil(d.size_bytes / 1024))} KB`],
                ['Grant ends', utc(d.grant_expires_at)],
              ] as const
            ).map(([k, v]) => (
              <tr key={k}>
                <th scope="row" class={styles.factKey}>
                  {k}
                </th>
                <td class={`mono ${styles.wrap}`}>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <div class="vlm-doc-preview">
        <div class="sub-block-head">
          <span class="mono muted-xs">SANITISED ORIGINAL &middot; OPENS OUTSIDE THE BACK-OFFICE</span>
        </div>
        {url === null ? (
          <Note testId="no-link">
            No read link: this environment has no document store for the ops-api, or the document kept no
            sanitised copy.
          </Note>
        ) : (
          <a
            class="btn-ink btn-xs"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            referrerpolicy="no-referrer"
            data-testid="document-link"
          >
            Open the document (new tab, expires with the grant)
          </a>
        )}
      </div>
    </>
  );
}
