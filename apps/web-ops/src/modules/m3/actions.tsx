import { apiPath } from '@prometheus/api-client';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { showToast } from '../../toast';
import { ConfirmModal, describedBy, Field, SignedText, StepUpModal, visibleText } from '../../ui/actions';
import { idTail } from '../../ui/format';
import styles from '../../ui/ops.module.css';
import { staffReasonError } from '../m2/data';
import {
  APPLICATION_NOTE_CODES,
  COUNTRY,
  TAKEOVER_REASON_CODES,
  WAIVER_REASON_CODES,
  breakGlassReasonError,
  isIsoDate,
  runApplicationAction,
  sendMessage,
  waiveChecklistItem,
  type Applicant360,
  type Application360,
  type ApplicationAction,
  type ApplicationNoteCode,
  type ChecklistItem,
  type Document360,
  type GrantAnswer,
  type TakeoverReasonCode,
  type WaiverReasonCode,
} from './data';

/**
 * The M3 mutations, each on the shared confirmations of `ui/actions.tsx`: the step-up ones (break-glass reveal, takeover, profile correction,
 * document decision) through THE one `StepUpModal` with a renderer per signed key; the others (application controls, a waiver, a staff
 * reply) through `ConfirmModal`. The parent keys each modal by its subject (`useDialogSubject`), so nothing typed for one student, application
 * or document survives into the next opening.
 */

const mono = (v: string | boolean | number | null) => (
  <span class="mono">{v === null ? 'null' : typeof v === 'string' ? visibleText(v) : String(v)}</span>
);

function ReasonField({
  id,
  label,
  value,
  onInput,
  error,
  inputRef,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly onInput: (v: string) => void;
  readonly error: string | undefined;
  readonly inputRef?: { current: HTMLInputElement | null };
}) {
  // one line: the staff and break-glass reasons refuse control characters (a line break included)
  return (
    <Field id={id} label={label} error={error}>
      <input
        {...(inputRef === undefined ? {} : { ref: inputRef })}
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

/** BREAK_GLASS_APPLICANT_PII: a 20+ character reason, signed; the server opens a 300 s grant and the 360 view answers unmasked for it. */
export function RevealModal({
  open,
  applicantId,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly applicantId: string;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>();
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="BREAK_GLASS_APPLICANT_PII"
      title={`Reveal the PII of student ${idTail(applicantId)}`}
      verb="reveal for 5 minutes →"
      initialFocus={() => ref.current}
      form={
        <>
          <p class="slab-hint">
            Break-glass (docs/08 §4): the name, e-mail, phone and date of birth are shown unmasked to you for
            300 seconds, never extended. Your reason and the grant are written to admin_audit_log.
          </p>
          <ReasonField
            id="revealReason"
            label="MANDATORY BREAK-GLASS REASON (MIN 20 CHARS)"
            value={reason}
            onInput={setReason}
            error={error}
            inputRef={ref}
          />
        </>
      }
      build={() => {
        const t = reason.trim();
        const e = breakGlassReasonError(t) ?? undefined;
        setError(e);
        return e === undefined ? { applicant_id: applicantId, reason: t } : null;
      }}
      effect={() =>
        'Opens a 300-second break-glass grant on this student for you alone. The 360 view then shows the identity unmasked until the grant ends; it is masked again at once after.'
      }
      renderers={{ applicant_id: mono, reason: (v) => <SignedText value={v} /> }}
      send={(envelope, key) =>
        api.post<GrantAnswer>(apiPath`/api/v1/admin/applicants/${applicantId}/pii-reveal`, envelope, {
          idempotencyKey: key,
        })
      }
      onDone={async () => {
        await onDone();
        onClose();
        showToast('BREAK-GLASS GRANT (admin_audit_log)', 'PII revealed to you for 5 minutes.');
      }}
    />
  );
}

/** HUMAN_TAKEOVER: pause the AI counselor for this student (a human replies), or hand the thread back. */
export function TakeoverModal({
  open,
  applicantId,
  active,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly applicantId: string;
  readonly active: boolean;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  const [code, setCode] = useState<TakeoverReasonCode | ''>('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ code?: string; reason?: string }>({});
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="HUMAN_TAKEOVER"
      title={active ? 'Pause the AI for this student' : 'Hand the conversation back to the AI'}
      verb={active ? 'pause AI →' : 'hand back →'}
      initialFocus={() => ref.current}
      form={
        <div class={styles.form}>
          <Field id="takeoverCode" label="REASON CODE" error={errors.code}>
            <select
              ref={ref}
              id="takeoverCode"
              class="filter-select"
              value={code}
              onChange={(e) => setCode(e.currentTarget.value as TakeoverReasonCode | '')}
              {...describedBy('takeoverCode', errors.code)}
            >
              <option value="">Choose a reason…</option>
              {TAKEOVER_REASON_CODES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <div class={styles.wide}>
            <ReasonField
              id="takeoverReason"
              label="AUDIT NOTE (MIN 3 CHARS, NOT ABOUT THE STUDENT)"
              value={reason}
              onInput={setReason}
              error={errors.reason}
            />
          </div>
        </div>
      }
      build={() => {
        const t = reason.trim();
        const next = {
          ...(code === '' ? { code: 'Choose the reason code.' } : {}),
          ...(staffReasonError(t) === null ? {} : { reason: staffReasonError(t) ?? '' }),
        };
        setErrors(next);
        if (code === '' || next.reason !== undefined) return null;
        return { applicant_id: applicantId, active, reason_code: code, reason: t };
      }}
      effect={(p) =>
        p.active
          ? 'The AI counselor stops answering this student before its next turn; you reply from this console. Written to admin_audit_log.'
          : 'The AI counselor answers this student again from its next turn. Written to admin_audit_log.'
      }
      renderers={{
        applicant_id: mono,
        active: mono,
        reason_code: mono,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ active: boolean; changed: boolean }>(
          apiPath`/api/v1/admin/applicants/${applicantId}/human-takeover`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={async (r) => {
        await onDone();
        onClose();
        showToast(
          `HUMAN TAKEOVER ${r.active ? 'ON' : 'OFF'} (admin_audit_log)`,
          r.changed ? 'The thread changed hands.' : 'The thread was already in this state: nothing changed.',
        );
      }}
    />
  );
}

/**
 * PROFILE_CORRECTION: the 0020 definer rewrites date of birth, citizenship and residence. The minor-notice acknowledgement is the
 * STUDENT's (when they acknowledged which COPY-U1 text, from the 360 read): the correction carries it unchanged, and `null` when none is on
 * file. Staff never mint one: a correction that makes the student a minor without an acknowledgement is refused by the profile's constraint.
 */
export function ProfileCorrectionModal({
  open,
  data,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly data: Pick<Applicant360, 'applicant_id' | 'profile'>;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [dob, setDob] = useState('');
  const [citizenship, setCitizenship] = useState(data.profile.citizenship_country ?? '');
  const [residence, setResidence] = useState(data.profile.residence_country ?? '');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<
    Partial<Record<'dob' | 'citizenship' | 'residence' | 'reason', string>>
  >({});
  const applicantId = data.applicant_id;
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="PROFILE_CORRECTION"
      title={`Correct the profile of student ${idTail(applicantId)}`}
      verb="correct profile →"
      initialFocus={() => ref.current}
      form={
        <div class={styles.form}>
          <Field id="pcDob" label="DATE OF BIRTH (YYYY-MM-DD)" error={errors.dob}>
            <input
              ref={ref}
              id="pcDob"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              placeholder="YYYY-MM-DD"
              value={dob}
              onInput={(e) => setDob(e.currentTarget.value)}
              {...describedBy('pcDob', errors.dob)}
            />
          </Field>
          <Field id="pcCitizenship" label="CITIZENSHIP (ISO 3166 ALPHA-2)" error={errors.citizenship}>
            <input
              id="pcCitizenship"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              maxLength={2}
              value={citizenship}
              onInput={(e) => setCitizenship(e.currentTarget.value.toUpperCase())}
              {...describedBy('pcCitizenship', errors.citizenship)}
            />
          </Field>
          <Field id="pcResidence" label="RESIDENCE (ISO 3166 ALPHA-2)" error={errors.residence}>
            <input
              id="pcResidence"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              maxLength={2}
              value={residence}
              onInput={(e) => setResidence(e.currentTarget.value.toUpperCase())}
              {...describedBy('pcResidence', errors.residence)}
            />
          </Field>
          <div class={styles.wide}>
            <ReasonField
              id="pcReason"
              label="MANDATORY AUDIT REASON (MIN 3 CHARS)"
              value={reason}
              onInput={setReason}
              error={errors.reason}
            />
          </div>
          <p class={`slab-hint ${styles.wide}`}>
            The date of birth is typed in full (the view shows it masked). The student&rsquo;s minor-notice
            acknowledgement is carried unchanged ({ackLine(data.profile)}); staff never create one, so a
            correction that makes the student a minor without it is refused by the server.
          </p>
        </div>
      }
      build={() => {
        const t = reason.trim();
        const next = {
          ...(isIsoDate(dob.trim()) ? {} : { dob: 'A date reads YYYY-MM-DD and must exist.' }),
          ...(COUNTRY.test(citizenship) ? {} : { citizenship: 'Two capital letters (e.g. AZ).' }),
          ...(COUNTRY.test(residence) ? {} : { residence: 'Two capital letters (e.g. AZ).' }),
          ...(staffReasonError(t) === null ? {} : { reason: staffReasonError(t) ?? '' }),
        };
        setErrors(next);
        if (Object.keys(next).length > 0) return null;
        return {
          applicant_id: applicantId,
          dob: dob.trim(),
          citizenship_country: citizenship,
          residence_country: residence,
          minor_notice_ack_at: data.profile.minor_notice_ack_at,
          minor_notice_copy_sha256: data.profile.minor_notice_copy_sha256,
          reason: t,
        };
      }}
      effect={(p) => (
        <>
          The profile of student {idTail(p.applicant_id)} (version {String(data.profile.profile_version)}) is
          rewritten and its version goes up by one. Written to admin_audit_log.
          <span class={styles.diff} data-testid="correction-diff">
            {`date of birth: (masked) → ${p.dob}\ncitizenship: ${data.profile.citizenship_country ?? '—'} → ${p.citizenship_country}\nresidence: ${data.profile.residence_country ?? '—'} → ${p.residence_country}\nminor-notice acknowledgement: ${ackLine(data.profile)} → unchanged`}
          </span>
        </>
      )}
      renderers={{
        applicant_id: mono,
        dob: mono,
        citizenship_country: mono,
        residence_country: mono,
        minor_notice_ack_at: mono,
        minor_notice_copy_sha256: mono,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post<{ applicant_id: string; profile_version: number }>(
          apiPath`/api/v1/admin/applicants/${applicantId}/profile-correction`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={async (r) => {
        await onDone();
        onClose();
        showToast('PROFILE CORRECTED (admin_audit_log)', `Profile version ${String(r.profile_version)}.`);
      }}
    />
  );
}

/** DOC_OVERRIDE: approve or refuse a document the pipeline parked for a human (NEEDS_HUMAN_GLANCE); Art. 9 documents only for S/O (L3). */
export function DocOverrideModal({
  open,
  doc,
  canView,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly doc: Document360;
  /** R7 M-6: may this role open the document (break-glass)? A role that cannot see it is not offered a blind approval. */
  readonly canView: boolean;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  const [decision, setDecision] = useState<'APPROVE' | 'REJECT' | ''>('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ decision?: string; reason?: string }>({});
  return (
    <StepUpModal
      open={open}
      onClose={onClose}
      action="DOC_OVERRIDE"
      title={`Decide document ${idTail(doc.id)} (${doc.document_type})`}
      verb="record decision →"
      initialFocus={() => ref.current}
      form={
        <div class={styles.form}>
          {canView ? null : (
            <p class={`slab-hint ${styles.wide}`} data-testid="cannot-view">
              You cannot view this document (opening it is a break-glass action of SUPER_ADMIN and
              OPS_MANAGER). Approving a document you have not seen is held until product rules on it; you may
              reject it, or leave it for a supervisor.
            </p>
          )}
          <Field id="ovDecision" label="DECISION" error={errors.decision}>
            <select
              ref={ref}
              id="ovDecision"
              class="filter-select"
              value={decision}
              onChange={(e) => setDecision(e.currentTarget.value as 'APPROVE' | 'REJECT' | '')}
              {...describedBy('ovDecision', errors.decision)}
            >
              <option value="">Choose…</option>
              <option value="APPROVE" disabled={!canView}>
                APPROVE — approve manually (override the AI)
              </option>
              <option value="REJECT">REJECT — refuse; the student re-uploads</option>
            </select>
          </Field>
          <div class={styles.wide}>
            <ReasonField
              id="ovReason"
              label="MANDATORY AUDIT REASON (MIN 3 CHARS)"
              value={reason}
              onInput={setReason}
              error={errors.reason}
            />
          </div>
        </div>
      }
      build={() => {
        const t = reason.trim();
        const next = {
          ...(decision === '' ? { decision: 'Choose approve or reject.' } : {}),
          ...(staffReasonError(t) === null ? {} : { reason: staffReasonError(t) ?? '' }),
        };
        setErrors(next);
        if (decision === '' || next.reason !== undefined || (decision === 'APPROVE' && !canView)) return null;
        return { document_id: doc.id, decision, reason: t };
      }}
      effect={(p) =>
        p.decision === 'APPROVE'
          ? 'The document becomes VALIDATED and is linked to the checklist items of its slot. Written to admin_audit_log.'
          : 'The document becomes REJECTED; the student is asked for a new upload. Written to admin_audit_log.'
      }
      renderers={{ document_id: mono, decision: mono, reason: (v) => <SignedText value={v} /> }}
      send={(envelope, key) =>
        api.post<{ document_id: string; status: string; checklist_validated: number }>(
          apiPath`/api/v1/admin/documents/${doc.id}/override`,
          envelope,
          { idempotencyKey: key },
        )
      }
      onDone={async (r) => {
        await onDone();
        onClose();
        showToast(
          `DOCUMENT ${r.status} (admin_audit_log)`,
          `${String(r.checklist_validated)} checklist item(s) validated.`,
        );
      }}
    />
  );
}

const ACTION_COPY: Readonly<
  Record<ApplicationAction, { readonly title: string; readonly effect: string; readonly verb: string }>
> = {
  'resolve-ops-review': {
    title: 'Close the application as ineligible',
    effect:
      'OPS_REVIEW_REQ → CANCELLED_INELIGIBLE. The money is a separate refund (Module 6). Written to admin_audit_log with your note code.',
    verb: 'Close as ineligible →',
  },
  're-resolve': {
    title: 'Re-resolve the requirements',
    effect:
      'The requirement resolution (WF-02) runs again on its next attempt: the application returns to PAID_RESOLVING_REQ. Refused while a run may still be working or while the Wiki is not servable.',
    verb: 'Re-resolve →',
  },
  'unlock-dispute-swap': {
    title: 'Unlock the won-dispute swap lock',
    effect:
      'Clears the swap lock a WON chargeback dispute left on this application’s lineage. Refused while any other dispute of the lineage is still open.',
    verb: 'Unlock →',
  },
  'mark-submitted': {
    title: 'Record the application as submitted',
    effect:
      'Records the portal submission on the student’s behalf. Only for a student who started the guided hand-over (the submission pack); the Stage 6 gates still apply. Written to admin_audit_log.',
    verb: 'Record submitted →',
  },
};

/** The four application controls (APPLICATION_OPS_WORK): confirmed, a note CODE (never a sentence), the server's refusal in words. */
export function ApplicationActionModal({
  open,
  app,
  action,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly app: Application360;
  readonly action: ApplicationAction;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  const [note, setNote] = useState<ApplicationNoteCode | ''>('');
  const [ref2, setRef2] = useState('');
  const copy = ACTION_COPY[action];
  const refError = ref2.length > 128 ? 'At most 128 characters.' : null;
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker={`AUDIT-LOGGED · APPLICATION_${action.toUpperCase().replace(/-/g, '_')}`}
      title={`${copy.title} (${idTail(app.id)})`}
      confirmLabel={copy.verb}
      ready={note !== '' && refError === null}
      initialFocus={() => ref.current}
      run={(key) => runApplicationAction(app.id, action, note as ApplicationNoteCode, ref2, key)}
      onDone={async (r) => {
        await onDone();
        onClose();
        showToast(
          'APPLICATION UPDATED (admin_audit_log)',
          r.status === undefined
            ? `Application ${idTail(r.application_id)}: ${String(r.cleared ?? 0)} lock(s) cleared.`
            : `Application ${idTail(r.application_id)} is now ${r.status}.`,
        );
      }}
    >
      <p class="slab-hint">{copy.effect}</p>
      <div class="grad-summary-strip mono">
        <span>{app.admission_season}</span>
        <span>{app.status}</span>
      </div>
      <div class={styles.form}>
        <Field id="appNote" label="NOTE CODE">
          <select
            ref={ref}
            id="appNote"
            class="filter-select"
            value={note}
            onChange={(e) => setNote(e.currentTarget.value as ApplicationNoteCode | '')}
          >
            <option value="">Choose a note code…</option>
            {APPLICATION_NOTE_CODES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </Field>
        {action === 'mark-submitted' ? (
          <Field id="appRef" label="PORTAL REFERENCE (OPTIONAL)" error={refError}>
            <input
              id="appRef"
              class={`filter-select ${styles.input}`}
              autoComplete="off"
              value={ref2}
              onInput={(e) => setRef2(e.currentTarget.value)}
              {...describedBy('appRef', refError)}
            />
          </Field>
        ) : null}
      </div>
    </ConfirmModal>
  );
}

export function WaiveModal({
  open,
  app,
  item,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly app: Application360;
  readonly item: ChecklistItem;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const ref = useRef<HTMLSelectElement>(null);
  const [code, setCode] = useState<WaiverReasonCode | ''>('');
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · CHECKLIST_ITEM_WAIVED"
      title={`Waive ${item.requirement_code}`}
      confirmLabel="Waive item →"
      ready={code !== ''}
      initialFocus={() => ref.current}
      run={(key) => waiveChecklistItem(app.id, item.id, code as WaiverReasonCode, key)}
      onDone={async (r) => {
        await onDone();
        onClose();
        showToast('ITEM WAIVED (admin_audit_log)', `Application is now ${r.application_status}.`);
      }}
    >
      <p class="slab-hint">
        The item becomes WAIVED for a human reason and the application&rsquo;s readiness is recomputed.
        Written to admin_audit_log.
      </p>
      <Field id="waiveCode" label="WAIVER REASON">
        <select
          ref={ref}
          id="waiveCode"
          class="filter-select"
          value={code}
          onChange={(e) => setCode(e.currentTarget.value as WaiverReasonCode | '')}
        >
          <option value="">Choose a reason…</option>
          {WAIVER_REASON_CODES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </Field>
    </ConfirmModal>
  );
}

/** The student's minor-notice acknowledgement in words (from the 360 read). */
function ackLine(
  profile: Pick<Applicant360['profile'], 'minor_notice_ack_at' | 'minor_notice_copy_sha256'>,
): string {
  return profile.minor_notice_ack_at === null || profile.minor_notice_copy_sha256 === null
    ? 'none on file'
    : `given ${profile.minor_notice_ack_at.slice(0, 10)}, text ${profile.minor_notice_copy_sha256.slice(0, 12)}…`;
}

/** A staff reply inside a takeover; its `client_message_id` is minted once per review, so a retry is the same message (200 replay). */
export function MessageModal({
  open,
  applicantId,
  content,
  clientId,
  telegramLinked,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly applicantId: string;
  readonly content: string;
  /** From the 360 read (R7 M-2): where the reply will be delivered. */
  readonly telegramLinked: boolean;
  /** The draft's id (owned by the view, R7 H-3). */
  readonly clientId: string;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  return (
    <ConfirmModal
      open={open}
      onClose={onClose}
      kicker="AUDIT-LOGGED · APPLICANT_MESSAGE_SENT"
      title="Send this reply to the student"
      confirmLabel="Send reply →"
      run={(key) => sendMessage(applicantId, clientId, content, key)}
      onDone={async (r) => {
        await onDone();
        onClose();
        showToast(
          r.replay ? 'REPLY ALREADY SENT' : 'REPLY SENT (admin_audit_log)',
          r.delivery === 'TELEGRAM_QUEUED'
            ? 'Queued to the student’s Telegram and shown in the web thread.'
            : r.delivery === 'WEB_ONLY'
              ? 'The student has no linked Telegram: the reply is in the web thread only.'
              : 'This reply was already sent.',
        );
      }}
    >
      {/* R7 M-2: the channel from the 360 read's telegram_linked; the server still decides, and the toast says what it did */}
      <p class="slab-hint" data-testid="reply-channel">
        {telegramLinked
          ? 'Delivered to the student’s linked Telegram chat and shown in their web thread.'
          : 'The student has no linked Telegram: the reply is shown in their web thread only (they see it when they open the counselor).'}
      </p>
      <div class="locked-surfaces-box">
        <div class="locked-box-head mono">
          <span>THE EXACT TEXT THE STUDENT RECEIVES</span>
        </div>
        <p class={styles.turnText} data-testid="reply-preview">
          {content}
        </p>
      </div>
    </ConfirmModal>
  );
}
