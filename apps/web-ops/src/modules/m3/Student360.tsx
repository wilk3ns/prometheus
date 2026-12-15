import { useQuery, useQueryClient } from '@tanstack/preact-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'preact/hooks';
import { useMe } from '../../caps';
import { useDialogSubject } from '../../ui/actions';
import { daysUntil, idTail, int, newId, utc } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { OpsProblem } from '../../ui/problem';
import { Loading, Note, NotMeasured, TableScroll } from '../../ui/states';
import { deadlineCell } from '../m1/data';
import { APPLICANT_TONE } from './Directory';
import {
  ApplicationActionModal,
  DocOverrideModal,
  MessageModal,
  ProfileCorrectionModal,
  RevealModal,
  TakeoverModal,
  WaiveModal,
} from './actions';
import {
  APPLICANT_MESSAGE_MAX_CHARS,
  M3_KEY,
  applicant360Query,
  applicationActions,
  canWaive,
  type Applicant360,
  type Application360,
  type ApplicationAction,
  type ChecklistItem,
  type Document360,
  editReplyDraft,
  replyDraft,
  sentReplyDraft,
} from './data';
import { DocumentDrawer, OpenDocumentModal } from './documents';
import { HIDDEN_IDENTITY, armReveal, useRevealBox } from './reveal-box';

type Tab = 'profile' | 'applications' | 'documents' | 'conversation';
const TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'profile', label: 'Profile & Matches' },
  { id: 'applications', label: 'Applications' },
  { id: 'documents', label: 'Documents' },
  { id: 'conversation', label: 'Conversation' },
];
/** docs/08 Module 3 tabs the ops-api serves nothing for yet (CONTRACT_GAP): shown in place, disabled. */
const GAP_TABS: readonly { readonly label: string; readonly note: string }[] = [
  { label: 'Orders', note: 'Not available yet: the 360 view carries no order of the student.' },
];

export const APP_TONE: Readonly<Record<string, string>> = {
  PAID_RESOLVING_REQ: 'cobalt',
  OPS_REVIEW_REQ: 'crimson',
  COLLECTING_DOCS: 'amber',
  READY_TO_SUBMIT: 'emerald',
  SUBMITTED: 'emerald',
  DECISION_RECEIVED: 'emerald',
  HANDED_OVER: 'neutral',
  SWAPPED_CLOSED: 'neutral',
  CANCELLED_INELIGIBLE: 'neutral',
  EXPIRED_MISSED_DEADLINE: 'crimson',
};
export const DOC_TONE: Readonly<Record<string, string>> = {
  PENDING: 'neutral',
  VALIDATING: 'cobalt',
  VALIDATED: 'emerald',
  REJECTED: 'crimson',
  NEEDS_HUMAN_GLANCE: 'amber',
};
const ITEM_TONE: Readonly<Record<string, string>> = {
  MISSING: 'neutral',
  NEEDS_REVISION: 'crimson',
  VALIDATED: 'emerald',
  WAIVED: 'cobalt',
};
const ACTION_LABEL: Readonly<Record<ApplicationAction, string>> = {
  'resolve-ops-review': 'Close as ineligible…',
  're-resolve': 'Re-resolve requirements…',
  'unlock-dispute-swap': 'Unlock won-dispute swap…',
  'mark-submitted': 'Record as submitted…',
};

/** Ticks once a second while `active` (the grant countdowns). */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const mmss = (s: number): string => `${String(Math.floor(s / 60))}:${String(s % 60).padStart(2, '0')}`;

/**
 * Module 3 — Student 360° Inspector & Manual Steering Console (docs/08 Module 3), designed in the mockup's language (no mockup screen draws
 * it): the module head with the mask state, the action bar (takeover, break-glass reveal, profile correction), a "what's next" pulse of the
 * server's facts, and the sections as the mockup's inner tabs. The identity is the SERVER's mask until a passkey-signed break-glass grant
 * (SUPER_ADMIN / OPS_MANAGER, 300 s, never extended) makes it answer unmasked; the unmasked answer is dropped when the view goes, when the
 * grant ends (re-read, masked again) and at sign-out or idle expiry.
 */
export function Student360({ applicantId }: { readonly applicantId: string }) {
  const { caps } = useMe();
  const queryClient = useQueryClient();
  const view = useQuery(applicant360Query(applicantId));
  const [tab, setTab] = useState<Tab>('profile');
  const reveal = useDialogSubject<string>();
  const takeover = useDialogSubject<boolean>();
  // R7 M-1: the correction dialog holds the profile only, never the (possibly unmasked) identity
  const correct = useDialogSubject<Pick<Applicant360, 'applicant_id' | 'profile'>>();
  const appAction = useDialogSubject<{ readonly app: Application360; readonly action: ApplicationAction }>();
  const waive = useDialogSubject<{ readonly app: Application360; readonly item: ChecklistItem }>();
  const openDoc = useDialogSubject<Document360>();
  const override = useDialogSubject<Document360>();
  // the reviewed reply and the channel the 360 read stated when it was reviewed (R7 M-2)
  const message = useDialogSubject<{ readonly content: string; readonly telegramLinked: boolean }>();
  const [docGrant, setDocGrant] = useState<{ readonly doc: Document360; readonly expiresAt: string } | null>(
    null,
  );
  // R7 H-3 / N-6: the staff reply's client_message_id belongs to the DRAFT (its trimmed text), kept per applicant for the session: a cancel
  // and reopen, a retry after a lost answer, a whitespace edit or a visit to another student and back send the same id (the server answers
  // the existing message); a new id only when the content changes or the server acknowledged the send
  const [{ text: draft, id: draftId }, setReply] = useState(() => replyDraft(applicantId, newId));
  const editDraft = (v: string) => setReply(editReplyDraft(applicantId, v, newId));

  const box = useRevealBox(
    applicantId,
    view.data,
    () => {
      queryClient.setQueryData<Applicant360>([M3_KEY, '360', applicantId], (d) => {
        if (d === undefined || d.masked) return d;
        const { grant_expires_at: _expires, grant_remaining_ms: _left, ...rest } = d;
        return { ...rest, masked: true, identity: HIDDEN_IDENTITY };
      });
    },
    () => void view.refetch(),
  );
  // R7 H-1: what is rendered: the server's answer while the client's time box is open, the locally masked face after it
  const data: Applicant360 | undefined =
    view.data === undefined || view.data.masked || box.revealed
      ? view.data
      : { ...view.data, masked: true, identity: HIDDEN_IDENTITY };
  const left = box.left;
  const now = useNow(false);

  // the revealed answer leaves with the view: nothing of it outlives this screen (navigation to another student or module)
  useEffect(
    () => () => {
      queryClient.removeQueries({ queryKey: [M3_KEY, '360', applicantId] });
    },
    [queryClient, applicantId],
  );

  const reload = () => queryClient.invalidateQueries({ queryKey: [M3_KEY, '360', applicantId] });

  return (
    <section class="module-view is-active" id="viewModule3" aria-label="Module 3: Student 360">
      <div class="workspace-pad">
        <div class="module-head">
          <div>
            <div class="module-kicker mono">
              <Link to="/m3" className="link-btn mono">
                ← STUDENTS
              </Link>{' '}
              &middot; MODULE 03 &middot; STUDENT 360° &middot; {idTail(applicantId)}
            </div>
            <h1 class="module-title">Student 360°</h1>
          </div>
          <div class="module-head-meta">
            {data === undefined ? null : data.masked ? (
              <span class="meta-pill mono" data-testid="pii-state">
                PII MASKED
              </span>
            ) : (
              <span class="semantic-pill semantic-pill--amber mono" data-testid="pii-state" role="status">
                PII REVEALED &middot; {mmss(left)} LEFT
              </span>
            )}
            <button
              type="button"
              class="btn-neutral btn-xs"
              disabled={view.isFetching}
              onClick={() => void view.refetch()}
            >
              Refresh
            </button>
          </div>
        </div>

        {view.isError ? (
          <OpsProblem error={view.error} onRetry={() => void view.refetch()} />
        ) : data === undefined ? (
          <Loading what="the student file" />
        ) : (
          <>
            <ActionBar
              data={data}
              caps={caps}
              onReveal={() => reveal.show(applicantId)}
              onTakeover={(active) => takeover.show(active)}
              onCorrect={() => correct.show({ applicant_id: data.applicant_id, profile: data.profile })}
            />
            <WhatsNext data={data} now={now} />
            <div class={`inner-tabs ${styles.tabs}`} role="group" aria-label="Student 360 sections">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  class={`inner-tab${t.id === tab ? ' is-active' : ''}`}
                  aria-pressed={t.id === tab}
                  onClick={() => setTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
              {GAP_TABS.map((t) => (
                <button key={t.label} type="button" class="inner-tab" disabled title={t.note}>
                  {t.label}
                </button>
              ))}
            </div>
            {tab === 'profile' ? (
              <ProfileTab data={data} />
            ) : tab === 'applications' ? (
              <ApplicationsTab
                data={data}
                now={now}
                canWork={caps.has('APPLICATION_OPS_WORK')}
                onAction={(app, action) => appAction.show({ app, action })}
                onWaive={(app, item) => waive.show({ app, item })}
              />
            ) : tab === 'documents' ? (
              <DocumentsTab
                docs={data.documents}
                canOpen={caps.has('BREAK_GLASS_DOCUMENT')}
                canOverride={caps.has('DOC_OVERRIDE')}
                onOpen={(d) => openDoc.show(d)}
                onOverride={(d) => override.show(d)}
              />
            ) : (
              <ConversationTab
                data={data}
                canSend={caps.has('APPLICANT_MESSAGE_SEND')}
                draft={draft}
                onDraft={editDraft}
                onSend={() =>
                  message.show({ content: draft.trim(), telegramLinked: data.profile.telegram_linked })
                }
              />
            )}
          </>
        )}
      </div>

      {reveal.subject === null ? null : (
        <RevealModal
          key={reveal.key}
          open={reveal.open}
          applicantId={reveal.subject}
          onClose={reveal.hide}
          onDone={async () => {
            armReveal(applicantId);
            await reload();
          }}
        />
      )}
      {takeover.subject === null ? null : (
        <TakeoverModal
          key={takeover.key}
          open={takeover.open}
          applicantId={applicantId}
          active={takeover.subject}
          onClose={takeover.hide}
          onDone={reload}
        />
      )}
      {correct.subject === null ? null : (
        <ProfileCorrectionModal
          key={correct.key}
          open={correct.open}
          data={correct.subject}
          onClose={correct.hide}
          onDone={reload}
        />
      )}
      {appAction.subject === null ? null : (
        <ApplicationActionModal
          key={appAction.key}
          open={appAction.open}
          app={appAction.subject.app}
          action={appAction.subject.action}
          onClose={appAction.hide}
          onDone={reload}
        />
      )}
      {waive.subject === null ? null : (
        <WaiveModal
          key={waive.key}
          open={waive.open}
          app={waive.subject.app}
          item={waive.subject.item}
          onClose={waive.hide}
          onDone={reload}
        />
      )}
      {openDoc.subject === null ? null : (
        <OpenDocumentModal
          key={openDoc.key}
          open={openDoc.open}
          doc={openDoc.subject}
          onClose={openDoc.hide}
          onGranted={(doc, expiresAt) => setDocGrant({ doc, expiresAt })}
        />
      )}
      {override.subject === null ? null : (
        <DocOverrideModal
          key={override.key}
          open={override.open}
          doc={override.subject}
          canView={caps.has('BREAK_GLASS_DOCUMENT')}
          onClose={override.hide}
          onDone={reload}
        />
      )}
      {message.subject === null ? null : (
        <MessageModal
          key={message.key}
          open={message.open}
          applicantId={applicantId}
          content={message.subject.content}
          clientId={draftId}
          telegramLinked={message.subject.telegramLinked}
          onClose={message.hide}
          onDone={async () => {
            sentReplyDraft(applicantId);
            setReply(replyDraft(applicantId, newId));
            await reload();
          }}
        />
      )}
      <DocumentDrawer grant={docGrant} onClose={() => setDocGrant(null)} />
    </section>
  );
}

function ActionBar({
  data,
  caps,
  onReveal,
  onTakeover,
  onCorrect,
}: {
  readonly data: Applicant360;
  readonly caps: ReadonlySet<string>;
  readonly onReveal: () => void;
  readonly onTakeover: (active: boolean) => void;
  readonly onCorrect: () => void;
}) {
  const human = data.thread?.human_takeover_active === true;
  return (
    <section class="editorial-slab" aria-labelledby="m3ActionsTitle">
      <div class="slab-header slab-header--compact">
        <div>
          <div class="slab-kicker mono">MANUAL STEERING &middot; EVERY ACTION IN admin_audit_log</div>
          <h2 class="slab-title" id="m3ActionsTitle">
            Action bar
          </h2>
        </div>
        <div class="slab-header-right">
          <span
            class={`semantic-pill semantic-pill--${human ? 'amber' : 'emerald'} mono`}
            data-testid="takeover-state"
          >
            {human ? `HUMAN TAKEOVER · ${data.thread?.takeover_reason_code ?? ''}` : 'AI COUNSELOR ACTIVE'}
          </span>
        </div>
      </div>
      <div class={styles.actions}>
        {caps.has('HUMAN_TAKEOVER') ? (
          <button type="button" class="btn-ink btn-xs" onClick={() => onTakeover(!human)}>
            {human ? 'Hand back to the AI…' : 'Pause AI for this student…'}
          </button>
        ) : null}
        {caps.has('BREAK_GLASS_APPLICANT_PII') ? (
          data.masked ? (
            <button type="button" class="btn-neutral btn-xs" onClick={onReveal}>
              Reveal PII (break-glass)…
            </button>
          ) : null
        ) : (
          <span class="muted-xs mono">MASKED ONLY FOR YOUR ROLE</span>
        )}
        {caps.has('PROFILE_CORRECTION') ? (
          <button type="button" class="btn-neutral btn-xs" onClick={onCorrect}>
            Correct profile…
          </button>
        ) : null}
        {/* R7 M-5: the pre-fill controls were dropped with the co-pilot (ENG-T7 §1.1), so they are not offered at all */}
        {['Resend sign-off link', 'View as student'].map((label) => (
          <button
            key={label}
            type="button"
            class="btn-neutral btn-xs"
            disabled
            title="Not available yet: the ops-api has no route for this action."
          >
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}

/** docs/08 "What's Next" header, from the server's facts only: each application's state, its open mandatory items, its deadline. */
function WhatsNext({ data, now }: { readonly data: Applicant360; readonly now: number }) {
  const open = (a: Application360) =>
    a.checklist.filter((c) => c.is_mandatory && c.status !== 'VALIDATED' && c.status !== 'WAIVED').length;
  const needsHuman = data.documents.filter((d) => d.validation_status === 'NEEDS_HUMAN_GLANCE').length;
  const nearest = data.applications
    .map((a) => daysUntil(a.official_deadline_at, new Date(now)))
    .filter((d): d is number => d !== null)
    .sort((a, b) => a - b)[0];
  const d = deadlineCell(nearest ?? null);
  return (
    <section class="pulse-slab" aria-label="What's next">
      <div class="pulse-grid" data-testid="whats-next">
        <div class="pulse-cell">
          <span class="pulse-label mono">APPLICATIONS</span>
          <span class="pulse-val mono">{int(data.applications.length)}</span>
        </div>
        <div class="pulse-cell">
          <span class="pulse-label mono">OPEN MANDATORY ITEMS</span>
          <span class="pulse-val mono">{int(data.applications.reduce((n, a) => n + open(a), 0))}</span>
        </div>
        <div class="pulse-cell">
          <span class="pulse-label mono">DOCS NEEDING A HUMAN</span>
          <span class={`pulse-val mono${needsHuman > 0 ? ' exit-warn' : ''}`}>{int(needsHuman)}</span>
        </div>
        <div class="pulse-cell">
          <span class="pulse-label mono">NEAREST DEADLINE</span>
          <span
            class={`pulse-val mono${d.tone === 'crimson' ? ' exit-high' : d.tone === 'amber' ? ' exit-warn' : ''}`}
          >
            {d.text}
          </span>
        </div>
        <div class="pulse-cell">
          <span class="pulse-label mono">NEXT AUTOMATED ACTION</span>
          <span class="pulse-val mono" title="The ops-api does not serve the next automated action yet">
            —
          </span>
        </div>
      </div>
    </section>
  );
}

function Facts({
  label,
  rows,
}: {
  readonly label: string;
  readonly rows: readonly (readonly [string, string])[];
}) {
  return (
    <TableScroll label={label}>
      <table class="swiss-table swiss-table--compact">
        <caption class={styles.srOnly}>{label}</caption>
        <tbody>
          {rows.map(([k, v]) => (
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
  );
}

function ProfileTab({ data }: { readonly data: Applicant360 }) {
  const id = data.identity;
  const p = data.profile;
  return (
    <div class={styles.split}>
      <section class="editorial-slab" aria-labelledby="m3IdentityTitle">
        <div class="slab-header slab-header--compact">
          <div>
            <div class="slab-kicker mono">
              {data.masked ? 'MASKED BY THE SERVER' : 'UNMASKED · LIVE BREAK-GLASS GRANT · AUDITED'}
            </div>
            <h2 class="slab-title" id="m3IdentityTitle">
              Identity
            </h2>
          </div>
        </div>
        <div data-testid="identity" data-pii={data.masked ? 'masked' : 'revealed'}>
          <Facts
            label="Identity"
            rows={[
              ['Full name', id.full_name ?? '—'],
              ['E-mail', id.email ?? '—'],
              ['Phone', id.phone ?? '—'],
              ['Date of birth', id.date_of_birth ?? '—'],
            ]}
          />
        </div>
      </section>
      <section class="editorial-slab" aria-labelledby="m3ProfileTitle">
        <div class="slab-header slab-header--compact">
          <div>
            <div class="slab-kicker mono">PROFILE v{String(p.profile_version)}</div>
            <h2 class="slab-title" id="m3ProfileTitle">
              Profile
            </h2>
          </div>
          <span class={`semantic-pill semantic-pill--${APPLICANT_TONE[p.status] ?? 'neutral'} mono`}>
            {p.status}
          </span>
        </div>
        <Facts
          label="Profile"
          rows={[
            ['Applicant', data.applicant_id],
            ['Citizenship', p.citizenship_country ?? '—'],
            ['Residence', p.residence_country ?? '—'],
            ['Language', p.preferred_language.toUpperCase()],
            ['Channel', p.preferred_channel],
            ['Created', utc(p.created_at)],
          ]}
        />
      </section>
      <section class={`editorial-slab ${styles.wide}`} aria-labelledby="m3MatchesTitle">
        <div class="slab-header slab-header--compact">
          <div>
            <div class="slab-kicker mono">DOCS/08 MODULE 3 TAB 1</div>
            <h2 class="slab-title" id="m3MatchesTitle">
              Academic profile &amp; matches
            </h2>
          </div>
        </div>
        <NotMeasured what="The structured academic profile and the match list" />
      </section>
    </div>
  );
}

function ApplicationsTab({
  data,
  now,
  canWork,
  onAction,
  onWaive,
}: {
  readonly data: Applicant360;
  readonly now: number;
  readonly canWork: boolean;
  readonly onAction: (app: Application360, action: ApplicationAction) => void;
  readonly onWaive: (app: Application360, item: ChecklistItem) => void;
}) {
  if (data.applications.length === 0)
    return <Note testId="applications-empty">This student has no application yet.</Note>;
  return (
    <>
      {data.applications.map((a) => {
        const d = deadlineCell(daysUntil(a.official_deadline_at, new Date(now)));
        const done = a.checklist.filter((c) => c.status === 'VALIDATED' || c.status === 'WAIVED').length;
        return (
          <section key={a.id} class="editorial-slab" aria-labelledby={`app-${a.id}`} data-application={a.id}>
            <div class="slab-header">
              <div>
                <div class="slab-kicker mono">
                  {a.admission_season} &middot; PROGRAMME {a.program_id} &middot; {idTail(a.id)}
                </div>
                <h2 class="slab-title" id={`app-${a.id}`}>
                  Application {idTail(a.id)}
                </h2>
              </div>
              <div class="slab-header-right">
                <span class={`semantic-pill semantic-pill--${APP_TONE[a.status] ?? 'neutral'} mono`}>
                  {a.status}
                </span>
                <span class={`semantic-pill semantic-pill--${d.tone} mono`}>{d.text}</span>
              </div>
            </div>
            <div class="grad-summary-strip mono">
              <span>
                CHECKLIST {String(done)}/{String(a.checklist.length)} DONE
              </span>
              <span>DEADLINE {utc(a.official_deadline_at)}</span>
              <span>SUBMITTED {utc(a.submitted_at)}</span>
            </div>
            {a.checklist.length === 0 ? (
              <Note>No checklist yet (the requirements are still being resolved).</Note>
            ) : (
              <TableScroll label={`Checklist of application ${idTail(a.id)}`}>
                <table class="swiss-table swiss-table--compact">
                  <caption class={styles.srOnly}>Checklist of application {idTail(a.id)}</caption>
                  <thead>
                    <tr>
                      <th scope="col">REQUIREMENT</th>
                      <th scope="col">MANDATORY</th>
                      <th scope="col">STATUS</th>
                      <th scope="col">DOCUMENT</th>
                      <th scope="col">
                        <span class={styles.srOnly}>Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {a.checklist.map((c) => (
                      <tr key={c.id}>
                        <td class="mono">{c.requirement_code}</td>
                        <td class="mono">{c.is_mandatory ? 'YES' : 'NO'}</td>
                        <td>
                          <span
                            class={`semantic-pill semantic-pill--${ITEM_TONE[c.status] ?? 'neutral'} mono`}
                          >
                            {c.status}
                          </span>
                        </td>
                        <td class="mono">{idTail(c.linked_document_id)}</td>
                        <td>
                          {canWork && canWaive(a.status, c.status) ? (
                            <button type="button" class="link-btn mono" onClick={() => onWaive(a, c)}>
                              Waive…<span class={styles.srOnly}> {c.requirement_code}</span>
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScroll>
            )}
            {canWork ? (
              <div class={styles.actions}>
                {applicationActions(a.status).map((action) => (
                  <button
                    key={action}
                    type="button"
                    class="btn-neutral btn-xs"
                    onClick={() => onAction(a, action)}
                  >
                    {ACTION_LABEL[action]}
                  </button>
                ))}
              </div>
            ) : (
              <span class="muted-xs mono">APPLICATION CONTROLS ARE NOT PART OF YOUR ROLE</span>
            )}
          </section>
        );
      })}
    </>
  );
}

function DocumentsTab({
  docs,
  canOpen,
  canOverride,
  onOpen,
  onOverride,
}: {
  readonly docs: readonly Document360[];
  readonly canOpen: boolean;
  readonly canOverride: boolean;
  readonly onOpen: (d: Document360) => void;
  readonly onOverride: (d: Document360) => void;
}) {
  return (
    <section class="editorial-slab" aria-labelledby="m3DocsTitle">
      <div class="slab-header">
        <div>
          <div class="slab-kicker mono">ZERO-BIOMETRIC VAULT &middot; CONTENT ONLY UNDER BREAK-GLASS</div>
          <h2 class="slab-title" id="m3DocsTitle">
            Documents
          </h2>
        </div>
        <div class="slab-header-right">
          <span class="meta-pill mono">{String(docs.length)} DOCUMENTS</span>
        </div>
      </div>
      {docs.length === 0 ? (
        <Note testId="documents-empty">No document uploaded yet.</Note>
      ) : (
        <TableScroll label="Documents">
          <table class="swiss-table" data-testid="documents-table">
            <caption class={styles.srOnly}>Documents of the student</caption>
            <thead>
              <tr>
                <th scope="col">TYPE</th>
                <th scope="col">VERDICT</th>
                <th scope="col">REASON CODES</th>
                <th scope="col">FORMAT</th>
                <th scope="col" class="num">
                  SIZE
                </th>
                <th scope="col">UPLOADED</th>
                <th scope="col">
                  <span class={styles.srOnly}>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} data-document={d.id}>
                  <td class="mono">{d.document_type}</td>
                  <td>
                    <span
                      class={`semantic-pill semantic-pill--${DOC_TONE[d.validation_status] ?? 'neutral'} mono`}
                    >
                      {d.validation_status}
                    </span>
                  </td>
                  <td class={`mono ${styles.wrap}`}>
                    {d.reason_codes.length === 0 ? '—' : d.reason_codes.join(', ')}
                  </td>
                  <td class="mono">{d.mime}</td>
                  <td class="num">{int(Math.ceil(d.size_bytes / 1024))} KB</td>
                  <td class={`mono ${styles.nowrap}`}>{utc(d.created_at)}</td>
                  <td>
                    <div class={styles.actions}>
                      {canOpen ? (
                        <button type="button" class="link-btn mono" onClick={() => onOpen(d)}>
                          Open (break-glass)…
                        </button>
                      ) : null}
                      {/* R7 N-7: an Art. 9 document is decided only by a role that may view it (the server answers 403 ART9_MEDICAL_LOCK) */}
                      {canOverride &&
                      d.validation_status === 'NEEDS_HUMAN_GLANCE' &&
                      (d.art9 !== true || canOpen) ? (
                        <button type="button" class="link-btn mono" onClick={() => onOverride(d)}>
                          Decide…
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
      {canOpen ? null : (
        <p class="slab-hint">
          Opening a document&rsquo;s content is for SUPER_ADMIN and OPS_MANAGER only (break-glass, lock L3).
        </p>
      )}
    </section>
  );
}

function ConversationTab({
  data,
  canSend,
  draft,
  onDraft,
  onSend,
}: {
  readonly data: Applicant360;
  readonly canSend: boolean;
  readonly draft: string;
  readonly onDraft: (s: string) => void;
  readonly onSend: () => void;
}) {
  const thread = data.thread;
  const human = thread?.human_takeover_active === true;
  const text = draft.trim();
  const tooLong = draft.length > APPLICANT_MESSAGE_MAX_CHARS;
  return (
    <>
      <section class="editorial-slab" aria-labelledby="m3ThreadTitle">
        <div class="slab-header">
          <div>
            <div class="slab-kicker mono">COUNSELOR THREAD &middot; SCRUBBED AT STORAGE</div>
            <h2 class="slab-title" id="m3ThreadTitle">
              Conversation
            </h2>
          </div>
        </div>
        {thread === null || thread.messages.length === 0 ? (
          <Note testId="thread-empty">No message in this student&rsquo;s thread yet.</Note>
        ) : (
          <div class="obsidian-frame">
            <div class="obs-frame-bar mono">
              <span>{String(thread.messages.length)} MESSAGES</span>
              <span>{human ? 'HUMAN TAKEOVER' : 'AI COUNSELOR'}</span>
            </div>
            <ol class="transcript-list" data-testid="thread">
              {thread.messages.map((m) => (
                <li key={m.id} class="transcript-turn">
                  <div class={`${styles.turnHead} mono`}>
                    <span>
                      {m.direction} &middot; {m.channel}
                    </span>
                    <span>{utc(m.created_at)}</span>
                  </div>
                  <p class={styles.turnText}>{m.content}</p>
                </li>
              ))}
            </ol>
          </div>
        )}
        {canSend ? (
          human ? (
            <div class={styles.composer}>
              <label for="m3Reply" class="mono form-label">
                STAFF REPLY (THE SERVER CHOOSES THE CHANNEL; SHOWN AFTER SENDING)
              </label>
              <textarea
                id="m3Reply"
                class={`filter-select ${styles.input} ${styles.textarea}`}
                value={draft}
                maxLength={APPLICANT_MESSAGE_MAX_CHARS}
                onInput={(e) => onDraft(e.currentTarget.value)}
              />
              <div class={styles.composerFoot}>
                <span class="muted-xs mono">
                  {String(draft.length)}/{String(APPLICANT_MESSAGE_MAX_CHARS)}
                </span>
                <button
                  type="button"
                  class="btn-ink btn-xs"
                  disabled={text.length === 0 || tooLong}
                  onClick={onSend}
                >
                  Review &amp; send…
                </button>
              </div>
            </div>
          ) : (
            <Note testId="reply-needs-takeover">
              A staff reply is possible only while the AI is paused for this student (human takeover).
            </Note>
          )
        ) : null}
      </section>
      <section class="editorial-slab" aria-labelledby="m3VoiceTitle">
        <div class="slab-header slab-header--compact">
          <div>
            <div class="slab-kicker mono">DOCS/08 MODULE 3 TAB 3 &middot; UNIFIED TIMELINE</div>
            <h2 class="slab-title" id="m3VoiceTitle">
              Voice transcripts &amp; timeline
            </h2>
          </div>
        </div>
        <NotMeasured what="The voice-call transcripts and the unified timeline" />
      </section>
    </>
  );
}
