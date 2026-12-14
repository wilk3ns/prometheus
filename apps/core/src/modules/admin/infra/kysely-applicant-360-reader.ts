import { isHealthHandling, registryHandlingOf } from '../../requirements/index.js';
import { toKysely, type TxScope } from '@prometheus/db';
import type { Applicant360Facts, Applicant360ReadPort } from '../app/resolution-ports.js';

/** The student's file the operator sees: bounded (a runaway thread or document list never becomes a response of megabytes). */
export const MAX_360_MESSAGES = 60;
export const MAX_360_DOCUMENTS = 200;
const MAX_360_APPLICATIONS = 100;

/**
 * The 360 read model (docs/08 Module 3): identity and profile, the applications with their checklists, the documents (facts only: never a blob key, never extracted text, never a
 * report body), and the conversation thread (scrubbed content). It is RAW: `Applicant360Service` masks it, so the mask cannot be skipped by a reader that forgets it. It reads
 * the tables of other modules the way the economics and studio readers do (admin imports no module); it writes nothing.
 */
export class KyselyApplicant360Reader implements Applicant360ReadPort {
  async read(tx: TxScope, applicantId: string): Promise<Applicant360Facts | undefined> {
    const trx = toKysely(tx);
    const a = await trx
      .selectFrom('identity.applicant')
      .select([
        'full_name_latin',
        'personal_email',
        'phone_e164',
        'dob',
        'status',
        'citizenship_country',
        'residence_country',
        'preferred_language',
        'preferred_channel',
        'profile_version',
        'minor_notice_ack_at',
        'minor_notice_copy_sha256',
        'telegram_linked_at',
        'created_at',
      ])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    if (a === undefined) return undefined;
    const apps = await trx
      .selectFrom('apps.application')
      .select(['id', 'program_id', 'admission_season', 'status', 'official_deadline_at', 'submitted_at'])
      .where('applicant_id', '=', applicantId)
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(MAX_360_APPLICATIONS)
      .execute();
    const items =
      apps.length === 0
        ? []
        : await trx
            .selectFrom('apps.checklist_item')
            .select([
              'id',
              'application_id',
              'requirement_code',
              'is_mandatory',
              'status',
              'linked_document_id',
            ])
            .where(
              'application_id',
              'in',
              apps.map((x) => x.id),
            )
            .orderBy('requirement_code')
            .orderBy('id')
            .execute();
    // the reason codes come from the vault's own view of them (`document_issue_facts_v`): the report body is the vault's, and no other module names the column
    const docs = await trx
      .selectFrom('vault.document as d')
      .leftJoin('vault.document_issue_facts_v as f', 'f.document_id', 'd.id')
      .select([
        'd.id',
        'd.document_type',
        'd.validation_status',
        'f.reason_codes',
        'd.mime',
        'd.size_bytes',
        'd.created_at',
      ])
      .where('d.applicant_id', '=', applicantId)
      .orderBy('d.created_at', 'desc')
      .orderBy('d.id')
      .limit(MAX_360_DOCUMENTS)
      .execute();
    const thread = await trx
      .selectFrom('msg.conversation_thread')
      .select(['id', 'human_takeover_active', 'takeover_reason_code'])
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    const messages =
      thread === undefined
        ? []
        : await trx
            .selectFrom('msg.conversation_message')
            .select(['id', 'direction', 'channel', 'content_scrubbed', 'created_at'])
            .where('thread_id', '=', thread.id)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .limit(MAX_360_MESSAGES)
            .execute();
    return {
      identity: {
        fullNameLatin: a.full_name_latin,
        personalEmail: a.personal_email,
        phoneE164: a.phone_e164,
        dob: a.dob,
      },
      profile: {
        status: a.status,
        citizenshipCountry: a.citizenship_country,
        residenceCountry: a.residence_country,
        preferredLanguage: a.preferred_language,
        preferredChannel: a.preferred_channel,
        profileVersion: a.profile_version,
        minorNoticeAckAt: a.minor_notice_ack_at,
        minorNoticeCopySha256: a.minor_notice_copy_sha256,
        telegramLinked: a.telegram_linked_at !== null,
        createdAt: a.created_at,
      },
      applications: apps.map((x) => ({
        id: x.id,
        programId: x.program_id,
        admissionSeason: x.admission_season,
        status: x.status,
        officialDeadlineAt: x.official_deadline_at,
        submittedAt: x.submitted_at,
        checklist: items
          .filter((i) => i.application_id === x.id)
          .map((i) => ({
            id: i.id,
            requirementCode: i.requirement_code,
            isMandatory: i.is_mandatory,
            status: i.status,
            linkedDocumentId: i.linked_document_id,
          })),
      })),
      documents: docs.map((d) => ({
        id: d.id,
        documentType: d.document_type,
        validationStatus: d.validation_status,
        reasonCodes: d.reason_codes ?? [],
        mime: d.mime,
        sizeBytes: Number(d.size_bytes),
        createdAt: d.created_at,
        art9: isHealthHandling(registryHandlingOf(d.document_type)),
      })),
      thread:
        thread === undefined
          ? null
          : {
              humanTakeoverActive: thread.human_takeover_active,
              takeoverReasonCode: thread.takeover_reason_code,
              messages: [...messages].reverse().map((m) => ({
                id: m.id,
                direction: m.direction,
                channel: m.channel,
                contentScrubbed: m.content_scrubbed,
                createdAt: m.created_at,
              })),
            },
    };
  }
}
