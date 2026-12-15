import { apiPath } from '@prometheus/api-client';
import { useRef, useState } from 'preact/hooks';
import { api } from '../../api';
import { describedBy, Field, SignedText, StepUpModal, visibleText } from '../../ui/actions';
import styles from '../../ui/ops.module.css';

export const REDACT_REASON_MIN = 3;

/**
 * The `FEEDBACK_COMMENT_REDACT` step-up on the shared WYSIWYS modal (ADR-S-T7-14, R5a H-2): the operator types the reason, reviews the
 * frozen payload (every key of the contract's `{event_id, reason}` rendered, and its SHA-256), and signs it; that same frozen object goes
 * to `/step-up/options` and to the redaction route. The parent keys this modal by event, so a reason typed for one comment never reaches
 * another.
 */
export function RedactModal({
  open,
  eventId,
  onClose,
  onDone,
}: {
  readonly open: boolean;
  readonly eventId: string;
  readonly onClose: () => void;
  readonly onDone: () => Promise<void>;
}) {
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <StepUpModal
      open={open}
      onClose={() => {
        setReason('');
        setError(null);
        onClose();
      }}
      action="FEEDBACK_COMMENT_REDACT"
      title="Redact this feedback comment"
      verb="redact →"
      initialFocus={() => reasonRef.current}
      form={
        <Field
          id="redactReason"
          label={`MANDATORY AUDIT REASON (MIN ${String(REDACT_REASON_MIN)} CHARS)`}
          error={error}
        >
          <textarea
            ref={reasonRef}
            id="redactReason"
            class={`filter-select ${styles.textarea}`}
            rows={3}
            maxLength={500}
            value={reason}
            onInput={(e) => setReason(e.currentTarget.value)}
            {...describedBy('redactReason', error)}
          />
        </Field>
      }
      build={() => {
        if (reason.trim().length < REDACT_REASON_MIN) {
          setError(`Please enter at least ${String(REDACT_REASON_MIN)} characters of audit reason.`);
          return null;
        }
        setError(null);
        return { event_id: eventId, reason: reason.trim() };
      }}
      effect={() =>
        'The comment is replaced by [REMOVED] everywhere it is shown, for good. The reason is written to admin_audit_log.'
      }
      renderers={{
        event_id: (v) => <span class="mono">{visibleText(v)}</span>,
        reason: (v) => <SignedText value={v} />,
      }}
      send={(envelope, key) =>
        api.post(apiPath`/api/v1/admin/looking-glass/events/${eventId}/redact-comment`, envelope, {
          idempotencyKey: key,
        })
      }
      onDone={async () => {
        setReason('');
        await onDone();
      }}
    />
  );
}
