import type { Database } from '@prometheus/db';
import { isLocale, type Locale } from '@prometheus/copy';
import type {
  ApplicationNoticeData,
  ChecklistReadyData,
  DocIssueData,
  VaultPurgeNoticeData,
  NoticeSource,
  ScenarioAData,
} from '../app/notices.js';

/**
 * Reads what a notice needs (recipient, language, university name, reason codes, whether the choice is still open) over
 * `app_core`. Read-only; the personal e-mail is read here at send time and never stored by the workflow.
 */
export class KyselyNoticeSource implements NoticeSource {
  constructor(private readonly db: Database) {}

  async checklistReady(applicationIds: readonly string[]): Promise<ChecklistReadyData | null> {
    if (applicationIds.length === 0) return null;
    const rows = await this.db
      .selectFrom('apps.application as a')
      .innerJoin('identity.applicant as p', 'p.id', 'a.applicant_id')
      .innerJoin('wiki.program as g', 'g.id', 'a.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'g.university_id')
      .select(['p.id as applicant_id', 'p.personal_email', 'p.preferred_language', 'u.name_en'])
      .where('a.id', 'in', [...applicationIds])
      .orderBy('u.name_en')
      .execute();
    const first = rows[0];
    if (first === undefined) return null;
    return {
      applicantId: first.applicant_id,
      recipient: recipientOf(first.personal_email, first.preferred_language),
      universityNames: [...new Set(rows.map((r) => r.name_en))],
    };
  }

  async scenarioA(orderItemId: string): Promise<ScenarioAData | null> {
    const r = await this.db
      .selectFrom('commerce.order_item as i')
      .innerJoin('apps.application as a', 'a.order_item_id', 'i.id')
      .innerJoin('identity.applicant as p', 'p.id', 'a.applicant_id')
      .innerJoin('wiki.program as g', 'g.id', 'a.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'g.university_id')
      .select([
        'p.id as applicant_id',
        'i.scenario_a_choice_pending',
        'a.eligibility_reasons_json',
        'p.personal_email',
        'p.preferred_language',
        'u.name_en',
      ])
      .where('i.id', '=', orderItemId)
      .executeTakeFirst();
    if (r === undefined) return null;
    const reasons: unknown = r.eligibility_reasons_json;
    return {
      applicantId: r.applicant_id,
      recipient: recipientOf(r.personal_email, r.preferred_language),
      universityName: r.name_en,
      reasons: Array.isArray(reasons) ? reasons.filter((x): x is string => typeof x === 'string') : [],
      choicePending: r.scenario_a_choice_pending,
    };
  }

  async application(applicationId: string): Promise<ApplicationNoticeData | null> {
    const r = await this.db
      .selectFrom('apps.application as a')
      .innerJoin('identity.applicant as p', 'p.id', 'a.applicant_id')
      .innerJoin('wiki.program as g', 'g.id', 'a.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'g.university_id')
      .select([
        'p.id as applicant_id',
        'a.status',
        'a.portal_url',
        'a.official_deadline_at',
        'a.portal_reminders_enabled',
        'a.sends_email_notifications',
        'p.personal_email',
        'p.preferred_language',
        'u.name_en',
      ])
      .where('a.id', '=', applicationId)
      .executeTakeFirst();
    if (r === undefined) return null;
    const missing = await this.db
      .selectFrom('apps.checklist_item')
      .select(({ fn }) => fn.countAll<string>().as('n'))
      .where('application_id', '=', applicationId)
      .where('phase', '=', 'SUBMISSION')
      .where('is_mandatory', '=', true)
      .where('status', 'not in', ['VALIDATED', 'WAIVED'])
      .executeTakeFirstOrThrow();
    return {
      applicantId: r.applicant_id,
      recipient: recipientOf(r.personal_email, r.preferred_language),
      universityName: r.name_en,
      portalUrl: r.portal_url,
      status: r.status,
      officialDeadlineAt: r.official_deadline_at,
      missingMandatory: Number(missing.n),
      portalCheckWanted:
        r.status === 'SUBMITTED' && r.portal_reminders_enabled && !r.sends_email_notifications,
    };
  }

  async vaultPurge(applicantId: string): Promise<VaultPurgeNoticeData | null> {
    const r = await this.db
      .selectFrom('identity.applicant')
      .select(['personal_email', 'preferred_language'])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined ? null : { recipient: recipientOf(r.personal_email, r.preferred_language) };
  }

  async docIssue(documentId: string): Promise<DocIssueData | null> {
    const r = await this.db
      .selectFrom('vault.document as d')
      .innerJoin('identity.applicant as p', 'p.id', 'd.applicant_id')
      .select([
        'p.id as applicant_id',
        'd.document_type',
        'd.report_json',
        'p.personal_email',
        'p.preferred_language',
      ])
      .where('d.id', '=', documentId)
      .executeTakeFirst();
    if (r === undefined) return null;
    const report: unknown = r.report_json;
    const codes =
      typeof report === 'object' &&
      report !== null &&
      'reason_codes' in report &&
      Array.isArray(report.reason_codes)
        ? report.reason_codes.filter((x): x is string => typeof x === 'string')
        : [];
    return {
      applicantId: r.applicant_id,
      recipient: recipientOf(r.personal_email, r.preferred_language),
      documentType: r.document_type,
      reasonCodes: codes,
    };
  }
}

function recipientOf(
  email: string | null,
  language: string | null,
): { email: string | null; language: Locale } {
  return { email, language: language !== null && isLocale(language) ? language : 'en' };
}
