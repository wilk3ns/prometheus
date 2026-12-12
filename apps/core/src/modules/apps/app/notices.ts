import type { Locale } from '@prometheus/copy';
import type { EnqueueRequest } from '../../msg/index.js';
import type { NoticeRequest } from './blueprint-ports.js';
import { reasonLabel } from './reason-label.js';

/**
 * WF-07 notice sender (ENG-T5 4.1, TECH_CONSULT-9 M3): renders VERBATIM COPY-U1 strings (placeholders filled with
 * HTML-escaped values only) and ENQUEUES them in the durable e-mail outbox (`msg.outbox`, T6 M-A1b): the dispatcher renders from the template key and variables, sends, and records the provider message id. The caller (a durable
 * workflow whose id IS the dedupe key) makes `send` run once per key; an enqueue is idempotent on the dedupe key, and a delivery failure is the outbox's retry / bounce handling, not this step's.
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
  readonly applicantId: string;
  readonly recipient: NoticeRecipient;
  readonly universityNames: readonly string[];
}

export interface ScenarioAData {
  readonly applicantId: string;
  readonly recipient: NoticeRecipient;
  readonly universityName: string;
  readonly reasons: readonly string[];
  readonly choicePending: boolean;
}

export interface ApplicationNoticeData {
  readonly applicantId: string;
  readonly recipient: NoticeRecipient;
  readonly universityName: string;
  readonly portalUrl: string | null;
  /** The reminder is still wanted (submitted, reminders on, the university sends no mail of its own). */
  readonly portalCheckWanted: boolean;
  readonly status: string;
  readonly officialDeadlineAt: Date | null;
  /** Mandatory SUBMISSION-phase checklist lines that are neither VALIDATED nor WAIVED. */
  readonly missingMandatory: number;
}

export interface VaultPurgeNoticeData {
  readonly recipient: NoticeRecipient;
}

export interface DocIssueData {
  readonly applicantId: string;
  readonly recipient: NoticeRecipient;
  readonly documentType: string;
  readonly reasonCodes: readonly string[];
}

export interface NoticeSource {
  checklistReady(applicationIds: readonly string[]): Promise<ChecklistReadyData | null>;
  scenarioA(orderItemId: string): Promise<ScenarioAData | null>;
  application(applicationId: string): Promise<ApplicationNoticeData | null>;
  docIssue(documentId: string): Promise<DocIssueData | null>;
  vaultPurge(applicantId: string): Promise<VaultPurgeNoticeData | null>;
}

export type NoticeResult = 'SENT' | 'SKIPPED_NO_RECIPIENT' | 'SKIPPED_NOT_PENDING';

/** The notice sender's door to the outbox: one idempotent enqueue in its own transaction (the msg composition builds it). */
export interface NoticeOutbox {
  /**
   * `readyStamp`: the READY notice (TC-18 6.5). `apps.application.ready_notified_at` is set by a CAS in the SAME transaction as the enqueue, so
   * exactly one notice exists per application however many completions race (WF-02 and WF-04 both end here).
   */
  enqueue(req: EnqueueRequest, opts?: { readonly readyStamp: string }): Promise<'ENQUEUED' | 'DUPLICATE'>;
}

const DEADLINE_TEMPLATE = {
  '14D': 'msg.deadline_14d',
  '72H': 'msg.deadline_72h',
  APP: 'msg.app_deadline',
} as const;

export class NoticeSender {
  constructor(
    private readonly source: NoticeSource,
    private readonly outbox: NoticeOutbox,
    private readonly appPublicOrigin: string,
  ) {}

  async send(request: NoticeRequest): Promise<NoticeResult> {
    switch (request.kind) {
      case 'CHECKLIST_READY': {
        const data = await this.source.checklistReady(request.applicationIds);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        // COPY-U1 has no `msg.checklist_ready` subject: the verbatim line doubles as the subject (UPSTREAM marketing)
        return this.enqueue(request.dedupeKey, data.applicantId, data.recipient, 'msg.checklist_ready', {
          university_name: data.universityNames.join(', '),
          vault_url: `${this.appPublicOrigin}/applications`,
        });
      }
      case 'SCENARIO_A_GENERIC':
      case 'SCENARIO_A_REMINDER': {
        const data = await this.source.scenarioA(request.orderItemId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        if (request.kind === 'SCENARIO_A_REMINDER' && !data.choicePending) return 'SKIPPED_NOT_PENDING';
        const language = data.recipient.language;
        // a ZERO_CASH item has no refund choice to offer, which `scenario_a.body` promises: title only (TECH_CONSULT-12 Q2)
        if (request.kind === 'SCENARIO_A_GENERIC' && request.zeroCash)
          return this.enqueue(
            request.dedupeKey,
            data.applicantId,
            data.recipient,
            'notice.scenario_a_zero_cash',
            {
              university_name: data.universityName,
            },
          );
        return this.enqueue(request.dedupeKey, data.applicantId, data.recipient, 'notice.scenario_a', {
          university_name: data.universityName,
          reason: data.reasons.map((code) => reasonLabel(code, language)).join(', '),
        });
      }
      case 'READY_TO_SUBMIT': {
        const data = await this.source.application(request.applicationId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        return this.enqueue(
          request.dedupeKey,
          data.applicantId,
          data.recipient,
          'msg.ready_to_submit',
          {
            university_name: data.universityName,
            submission_pack_url: `${this.appPublicOrigin}/applications/${request.applicationId}`,
          },
          { applicationId: request.applicationId },
          true,
        );
      }
      case 'PORTAL_CHECK_REMINDER': {
        const data = await this.source.application(request.applicationId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        if (!data.portalCheckWanted) return 'SKIPPED_NOT_PENDING';
        return this.enqueue(
          request.dedupeKey,
          data.applicantId,
          data.recipient,
          'msg.portal_check_reminder',
          { university_name: data.universityName, uni_portal_url: data.portalUrl ?? '' },
          { applicationId: request.applicationId },
        );
      }
      case 'UNI_UPDATE': {
        const data = await this.source.application(request.applicationId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        // COPY-U1 binds the sentence (`msg.uni_update`); the summary slot carries the two public figures only (no descriptive prose is invented)
        return this.enqueue(
          request.dedupeKey,
          data.applicantId,
          data.recipient,
          'msg.uni_update',
          {
            university_name: data.universityName,
            summary: `${request.fromTuitionEur} → ${request.toTuitionEur} EUR`,
            app_url: `${this.appPublicOrigin}/applications/${request.applicationId}`,
          },
          { applicationId: request.applicationId },
        );
      }
      case 'DEADLINE': {
        const data = await this.source.application(request.applicationId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        // an application that was submitted, closed or swapped since the timer was armed has no deadline to remind about
        if (data.status !== 'COLLECTING_DOCS' && data.status !== 'READY_TO_SUBMIT')
          return 'SKIPPED_NOT_PENDING';
        // no deadline on file: there is nothing to remind about, and a made-up date (1970-01-01) must never reach an applicant
        if (data.officialDeadlineAt === null) return 'SKIPPED_NOT_PENDING';
        return this.enqueue(
          request.dedupeKey,
          data.applicantId,
          data.recipient,
          DEADLINE_TEMPLATE[request.which],
          {
            university_name: data.universityName,
            deadline_date: data.officialDeadlineAt.toISOString().slice(0, 10),
            missing_count: String(data.missingMandatory),
            vault_url: `${this.appPublicOrigin}/applications/${request.applicationId}`,
          },
          { applicationId: request.applicationId },
        );
      }
      case 'VAULT_PURGE_NOTICE': {
        const data = await this.source.vaultPurge(request.applicantId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        return this.enqueue(
          request.dedupeKey,
          request.applicantId,
          data.recipient,
          'msg.vault_purge_7d_notice',
          {
            purge_date: new Date(request.purgeEpoch * 1000).toISOString().slice(0, 10),
            portal_url: `${this.appPublicOrigin}/applications`,
          },
        );
      }
      case 'DOC_ISSUE': {
        const data = await this.source.docIssue(request.documentId);
        if (data === null || data.recipient.email === null) return 'SKIPPED_NO_RECIPIENT';
        return this.enqueue(request.dedupeKey, data.applicantId, data.recipient, 'msg.doc_issue', {
          document_type: data.documentType,
          issue_summary: data.reasonCodes
            .map((code) => reasonLabel(code, data.recipient.language))
            .join(', '),
          vault_url: `${this.appPublicOrigin}/applications`,
        });
      }
    }
  }

  private async enqueue(
    idempotencyKey: string,
    applicantId: string,
    recipient: NoticeRecipient,
    templateKey: string,
    payload: Readonly<Record<string, string>>,
    refs: { readonly applicationId?: string } = {},
    ready = false,
  ): Promise<NoticeResult> {
    await this.outbox.enqueue(
      {
        idempotencyKey,
        applicantId,
        ...refs,
        recipient: { role: 'APPLICANT', email: recipient.email ?? '' },
        channel: 'EMAIL',
        purpose: 'TRANSACTIONAL',
        templateKey,
        locale: recipient.language,
        payload,
      },
      ready && refs.applicationId !== undefined ? { readyStamp: refs.applicationId } : undefined,
    );
    return 'SENT';
  }
}
