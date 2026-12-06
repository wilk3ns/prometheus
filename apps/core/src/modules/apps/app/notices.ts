import { renderCopy, type Locale } from '@prometheus/copy';
import { MailDeliveryError, type MailTransportPort } from '@prometheus/infra-ports';
import type { NoticeRequest } from './blueprint-ports.js';
import { reasonLabel } from './reason-label.js';

/**
 * WF-07 notice sender (ENG-T5 4.1, TECH_CONSULT-9 M3): renders VERBATIM COPY-U1 strings (placeholders filled with
 * HTML-escaped values only) and hands them to the existing email port. No outbox, no Telegram (T6). The caller (a durable
 * workflow whose id IS the dedupe key) makes `send` run once per key; a transient mail failure is rethrown so the
 * workflow step retries it, a permanent bounce is logged and dropped.
 *
 * Copy bindings (no invented text): `msg.checklist_ready` for the unlock notice; for Scenario A the subject is
 * `scenario_a.title` and the body `scenario_a.body` verbatim (`{reason}` filled by `reasonLabel`) for the immediate notice and the
 * 48 h reminder. A ZERO_CASH item has no refund choice to offer, which `scenario_a.body` promises, so it carries
 * `scenario_a.title` as subject AND body (TECH_CONSULT-12 Q2; UPSTREAM marketing + legal: a ZERO_CASH key and reason labels).
 */
export interface NoticeRecipient {
  readonly email: string | null;
  readonly language: Locale;
}

export interface ChecklistReadyData {
  readonly recipient: NoticeRecipient;
  readonly universityNames: readonly string[];
}

export interface ScenarioAData {
  readonly recipient: NoticeRecipient;
  readonly universityName: string;
  readonly reasons: readonly string[];
  readonly choicePending: boolean;
}

export interface ApplicationNoticeData {
  readonly recipient: NoticeRecipient;
  readonly universityName: string;
  readonly portalUrl: string | null;
  /** The reminder is still wanted (submitted, reminders on, the university sends no mail of its own). */
  readonly portalCheckWanted: boolean;
}

export interface DocIssueData {
  readonly recipient: NoticeRecipient;
  readonly documentType: string;
  readonly reasonCodes: readonly string[];
}

export interface NoticeSource {
  checklistReady(applicationIds: readonly string[]): Promise<ChecklistReadyData | null>;
  scenarioA(orderItemId: string): Promise<ScenarioAData | null>;
  application(applicationId: string): Promise<ApplicationNoticeData | null>;
  docIssue(documentId: string): Promise<DocIssueData | null>;
}

export type NoticeResult = 'SENT' | 'SKIPPED_NO_RECIPIENT' | 'SKIPPED_NOT_PENDING' | 'BOUNCED';

export class NoticeSender {
  constructor(
    private readonly source: NoticeSource,
    private readonly mail: MailTransportPort,
    private readonly appPublicOrigin: string,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async send(request: NoticeRequest): Promise<NoticeResult> {
    switch (request.kind) {
      case 'CHECKLIST_READY': {
        const data = await this.source.checklistReady(request.applicationIds);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        const language = data.recipient.language;
        const text = renderCopy(
          language,
          'msg.checklist_ready',
          {
            university_name: data.universityNames.join(', '),
            vault_url: `${this.appPublicOrigin}/applications`,
          },
          { escape: 'html' },
        );
        // COPY-U1 has no `msg.checklist_ready` subject: the verbatim line doubles as the subject (UPSTREAM marketing)
        return this.deliver(data.recipient.email, language, text, text, request.dedupeKey);
      }
      case 'SCENARIO_A_GENERIC':
      case 'SCENARIO_A_REMINDER': {
        const data = await this.source.scenarioA(request.orderItemId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        if (request.kind === 'SCENARIO_A_REMINDER' && !data.choicePending) return 'SKIPPED_NOT_PENDING';
        const language = data.recipient.language;
        const vars = { university_name: data.universityName };
        const subject = renderCopy(language, 'scenario_a.title', vars, { escape: 'none' });
        if (request.kind === 'SCENARIO_A_GENERIC' && request.zeroCash)
          return this.deliver(
            data.recipient.email,
            language,
            subject,
            escapeText(subject),
            request.dedupeKey,
          );
        const body = renderCopy(
          language,
          'scenario_a.body',
          { reason: data.reasons.map((code) => reasonLabel(code, language)).join(', ') },
          { escape: 'html' },
        );
        return this.deliver(
          data.recipient.email,
          language,
          subject,
          `${escapeText(subject)}<br><br>${body}`,
          request.dedupeKey,
        );
      }
      case 'READY_TO_SUBMIT': {
        const data = await this.source.application(request.applicationId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        const language = data.recipient.language;
        const text = renderCopy(
          language,
          'msg.ready_to_submit',
          {
            university_name: data.universityName,
            submission_pack_url: `${this.appPublicOrigin}/applications/${request.applicationId}`,
          },
          { escape: 'html' },
        );
        return this.deliver(data.recipient.email, language, text, text, request.dedupeKey);
      }
      case 'PORTAL_CHECK_REMINDER': {
        const data = await this.source.application(request.applicationId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        if (!data.portalCheckWanted) return 'SKIPPED_NOT_PENDING';
        const language = data.recipient.language;
        const text = renderCopy(
          language,
          'msg.portal_check_reminder',
          { university_name: data.universityName, uni_portal_url: data.portalUrl ?? '' },
          { escape: 'html' },
        );
        return this.deliver(data.recipient.email, language, text, text, request.dedupeKey);
      }
      case 'DOC_ISSUE': {
        const data = await this.source.docIssue(request.documentId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        const language = data.recipient.language;
        const text = renderCopy(
          language,
          'msg.doc_issue',
          {
            document_type: data.documentType,
            issue_summary: data.reasonCodes.map((code) => reasonLabel(code, language)).join(', '),
            vault_url: `${this.appPublicOrigin}/applications`,
          },
          { escape: 'html' },
        );
        return this.deliver(data.recipient.email, language, text, text, request.dedupeKey);
      }
    }
  }

  private async deliver(
    to: string,
    language: Locale,
    subject: string,
    html: string,
    idempotencyKey: string,
  ): Promise<NoticeResult> {
    try {
      await this.mail.send({ to, subject, html, language, idempotencyKey });
      return 'SENT';
    } catch (error) {
      if (error instanceof MailDeliveryError && error.permanent) {
        this.log({ event: 'NOTICE_MAIL_BOUNCED', severity: 'P1', idempotencyKey });
        return 'BOUNCED';
      }
      throw error; // transient: the durable step retries
    }
  }
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
