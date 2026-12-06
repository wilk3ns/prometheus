import type { DocumentMime, DocumentReasonCode } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { DocumentConstraints, linkDocumentIn } from '../../apps/index.js';
import type { ApplicantFacts } from '../domain/document-judge.js';
import { decideMeter, type MeterVerdict } from '../domain/metering.js';
import { meterLockKey } from './meter-lock.js';
import type {
  DocumentWork,
  FinishInput,
  FinishOutcome,
  PriorVerdict,
  ValidationStore,
} from '../app/ports.js';

const FINAL = ['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE'] as const;

/** WF-04 persistence over `app_core` (ENG-T5 5.2). Non-commerce transactions: never L0 / L1 / L2. */
export class KyselyValidationStore implements ValidationStore {
  constructor(
    private readonly db: Database,
    private readonly seasonCode: string,
    private readonly now: () => Date,
  ) {}

  begin(documentId: string): Promise<DocumentWork | 'DONE' | 'MISSING'> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const d = await trx
        .selectFrom('vault.document as d')
        .innerJoin('apps.slot_group as g', 'g.id', 'd.slot_group_id')
        .select([
          'd.id',
          'd.applicant_id',
          'd.slot_group_id',
          'd.document_type',
          'd.mime',
          'd.size_bytes',
          'd.sha256',
          'd.quarantine_blob',
          'd.validation_status',
          'g.strictest_constraints_json',
        ])
        .where('d.id', '=', documentId)
        .forUpdate('d')
        .executeTakeFirst();
      if (d === undefined) return 'MISSING';
      if ((FINAL as readonly string[]).includes(d.validation_status)) return 'DONE';
      if (d.sha256 === null || d.quarantine_blob === null) return 'MISSING'; // not confirmed: nothing to validate
      if (d.validation_status === 'PENDING')
        await trx
          .updateTable('vault.document')
          .set({ validation_status: 'VALIDATING', updated_at: sql`now()` })
          .where('id', '=', documentId)
          .execute();
      const parsed = DocumentConstraints.safeParse(d.strictest_constraints_json);
      const c = parsed.success ? parsed.data : {};
      return {
        documentId: d.id,
        applicantId: d.applicant_id,
        slotGroupId: d.slot_group_id,
        documentType: d.document_type,
        mime: d.mime as DocumentMime,
        sizeBytes: Number(d.size_bytes),
        declaredSha256: d.sha256,
        quarantineKey: d.quarantine_blob,
        constraints: {
          max_mb: c.max_mb,
          max_pages: c.max_pages,
          formats: c.formats,
          min_validity_months: c.min_validity_months,
          preserve_pades: c.preserve_pades,
        },
        seasonCode: this.seasonCode,
      };
    });
  }

  recordCdr(args: {
    readonly inputSha256: string;
    readonly outSha256: string;
    readonly previewSha256: string | null;
  }): Promise<'RECORDED' | 'COLLISION'> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      // the same OUTPUT hash seen on a DIFFERENT input means the sanitiser is not a function of its input: park it for a human
      const clash = await trx
        .selectFrom('vault.cdr_output')
        .select('out_sha256')
        .where('out_sha256', '=', args.outSha256)
        .where('input_sha256', '<>', args.inputSha256)
        .executeTakeFirst();
      const previewClash =
        args.previewSha256 === null
          ? undefined
          : await trx
              .selectFrom('vault.cdr_preview')
              .select('preview_sha256')
              .where('preview_sha256', '=', args.previewSha256)
              .where('input_sha256', '<>', args.inputSha256)
              .executeTakeFirst();
      if (clash !== undefined || previewClash !== undefined) return 'COLLISION';
      await trx
        .insertInto('vault.cdr_output')
        .values({ out_sha256: args.outSha256, input_sha256: args.inputSha256 })
        .onConflict((oc) => oc.column('out_sha256').doNothing())
        .execute();
      if (args.previewSha256 !== null)
        await trx
          .insertInto('vault.cdr_preview')
          .values({ preview_sha256: args.previewSha256, input_sha256: args.inputSha256 })
          .onConflict((oc) => oc.column('preview_sha256').doNothing())
          .execute();
      return 'RECORDED';
    });
  }

  async findPrior(
    applicantId: string,
    documentType: string,
    inputSha256: string,
    excludeDocumentId: string,
  ): Promise<PriorVerdict | undefined> {
    const r = await this.db
      .selectFrom('vault.document')
      .select(['validation_status', 'report_json', 'expires_on'])
      .where('applicant_id', '=', applicantId)
      .where('document_type', '=', documentType)
      .where('sha256', '=', inputSha256)
      .where('id', '<>', excludeDocumentId)
      .where('validation_status', 'in', [...FINAL])
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (r === undefined) return undefined;
    const report: unknown = r.report_json;
    const reasons =
      typeof report === 'object' &&
      report !== null &&
      'reason_codes' in report &&
      Array.isArray(report.reason_codes)
        ? (report.reason_codes.filter((x): x is string => typeof x === 'string') as DocumentReasonCode[])
        : [];
    return {
      status: r.validation_status as PriorVerdict['status'],
      reasons,
      expiresOn: r.expires_on,
    };
  }

  async applicantFacts(applicantId: string): Promise<ApplicantFacts> {
    const a = await this.db
      .selectFrom('identity.applicant')
      .select(['dob', 'full_name_latin'])
      .where('id', '=', applicantId)
      .executeTakeFirst();
    const dob = a?.dob;
    return {
      dob: dob ?? null,
      fullNameLatin: a?.full_name_latin ?? null,
    };
  }

  meter(args: {
    readonly subsystem: 'DOC_VLM' | 'ESSAY_REVIEW';
    readonly applicantId: string;
    readonly slotGroupId: string | null;
    readonly applicationId: string | null;
    readonly seasonCode: string;
    readonly idempotencyKey: string;
  }): Promise<MeterVerdict> {
    return meterIn(this.db, args);
  }

  finish(input: FinishInput): Promise<FinishOutcome> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const { work, verdict, facts } = input;
      const doc = await trx
        .selectFrom('vault.document')
        .select('validation_status')
        .where('id', '=', work.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (doc === undefined || doc.validation_status !== 'VALIDATING') return { applied: false };
      const keep = verdict.status !== 'REJECTED';
      await trx
        .updateTable('vault.document')
        .set({
          validation_status: verdict.status,
          report_json: JSON.stringify({
            reason_codes: verdict.reasons,
            pages: facts.pages,
            preview_framing: facts.framing,
            doc_class: facts.docClass,
            class_confidence: facts.classConfidence,
            reused_verdict: facts.reused,
          }),
          out_sha256: facts.outSha256,
          preview_sha256: facts.previewSha256,
          pades_present: facts.padesPresent,
          extracted_text: keep ? facts.extractedText : null,
          expires_on: verdict.status === 'VALIDATED' ? verdict.expiresOn : null,
          // the sandbox wrote these objects: the row owns them (and so the erasure trigger does) even for a refused document
          clean_blob: facts.cleanKey,
          preview_blob: facts.previewKey,
          // the untrusted upload is gone from the row; the trigger enqueues its key (10 min backstop to the direct delete)
          quarantine_blob: null,
          ...(facts.outMime === null ? {} : { mime: facts.outMime }),
          ...(facts.outSizeBytes === null ? {} : { size_bytes: facts.outSizeBytes }),
          updated_at: sql`now()`,
        })
        .where('id', '=', work.documentId)
        .execute();
      if (!keep && (facts.cleanKey !== null || facts.previewKey !== null))
        // a refused document keeps no bytes: dropping the references enqueues the sandbox's objects for erasure (H5 trigger)
        await trx
          .updateTable('vault.document')
          .set({ clean_blob: null, preview_blob: null })
          .where('id', '=', work.documentId)
          .execute();
      return { applied: true };
    });
  }

  link(documentId: string): Promise<{ readonly readyApplicationIds: readonly string[] }> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => {
        const d = await trx
          .selectFrom('vault.document')
          .select([
            'applicant_id',
            'slot_group_id',
            'size_bytes',
            'mime',
            'report_json',
            'expires_on',
            'validation_status',
          ])
          .where('id', '=', documentId)
          .executeTakeFirst();
        if (d === undefined || d.validation_status !== 'VALIDATED') return { readyApplicationIds: [] };
        const report: unknown = d.report_json;
        const pages =
          typeof report === 'object' &&
          report !== null &&
          'pages' in report &&
          typeof report.pages === 'number'
            ? report.pages
            : undefined;
        const out = await linkDocumentIn(trx, {
          applicantId: d.applicant_id,
          slotGroupId: d.slot_group_id,
          document: {
            id: documentId,
            sizeBytes: Number(d.size_bytes),
            mime: d.mime,
            pages,
            expiresOn: d.expires_on ?? undefined,
          },
          asOf: this.now(),
        });
        return { readyApplicationIds: out.ready };
      },
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'wf04-link' },
    );
  }
}

/**
 * M10: one advisory lock per applicant serialises the count-and-insert, so ten concurrent confirms on one slot produce
 * exactly {cap} markers. The marker is keyed by the workflow step, so a retried step never counts twice.
 */
export async function meterIn(
  db: Database,
  args: {
    readonly subsystem: 'DOC_VLM' | 'ESSAY_REVIEW';
    readonly applicantId: string;
    readonly slotGroupId: string | null;
    readonly applicationId: string | null;
    readonly seasonCode: string;
    readonly idempotencyKey: string;
  },
): Promise<MeterVerdict> {
  return runTx(db, 'DEFAULT', async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${meterLockKey(args.applicantId)})`.execute(trx);
    const mine = await trx
      .selectFrom('vault.metered_call')
      .select('idempotency_key')
      .where('idempotency_key', '=', args.idempotencyKey)
      .executeTakeFirst();
    const count = async (extra: (q: ReturnType<typeof base>) => ReturnType<typeof base>): Promise<number> => {
      const r = await extra(base()).executeTakeFirstOrThrow();
      return Number(r.n);
    };
    const base = () =>
      trx
        .selectFrom('vault.metered_call')
        .select(({ fn }) => fn.countAll<string>().as('n'))
        .where('subsystem', '=', args.subsystem);
    const verdict = decideMeter(args.subsystem, {
      already: mine !== undefined,
      slot:
        args.slotGroupId === null ? 0 : await count((q) => q.where('slot_group_id', '=', args.slotGroupId)),
      application:
        args.applicationId === null
          ? 0
          : await count((q) => q.where('application_id', '=', args.applicationId)),
      applicant: await count((q) =>
        q.where('applicant_id', '=', args.applicantId).where('season_code', '=', args.seasonCode),
      ),
    });
    if (verdict !== 'OK') return verdict;
    await trx
      .insertInto('vault.metered_call')
      .values({
        idempotency_key: args.idempotencyKey,
        applicant_id: args.applicantId,
        subsystem: args.subsystem,
        slot_group_id: args.slotGroupId,
        application_id: args.applicationId,
        season_code: args.seasonCode,
      })
      .execute();
    return 'OK';
  });
}
