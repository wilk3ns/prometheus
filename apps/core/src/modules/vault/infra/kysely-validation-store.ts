import { DocClass, type DocumentMime, type DocumentReasonCode } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import {
  toRequirementCode,
  toSha256Hex,
  toUuid,
  type DurableKey,
  type Uuid,
} from '../../../durable/durable-types.js';
import { documentObjectKey } from '../../../durable/keys.js';
import { DocumentConstraints } from '../../apps/index.js';
import type { ApplicantFacts } from '../domain/document-judge.js';
import { handlingOf } from '../domain/requirement-handling.js';
import { REQUIREMENT_REGISTRY_VERSION } from '../../requirements/index.js';
import { decideMeter, type MeterVerdict } from '../domain/metering.js';
import { linkValidatedDocumentIn } from './document-link.js';
import { meterLockKey } from './meter-lock.js';
import type {
  DocumentWork,
  FinishInput,
  FinishOutcome,
  PriorDocument,
  PriorVerdict,
  ValidationStore,
} from '../app/ports.js';

const FINAL = ['VALIDATED', 'REJECTED', 'NEEDS_HUMAN_GLANCE'] as const;

/** WF-04 persistence over `app_core` (ENG-T5 5.2). Non-commerce transactions: never L0 / L1 / L2. */
/** The quarantine object key is `doc/{id}/q` by construction (`createUpload`); anything else is refused, never persisted into a durable step. */
function quarantineKeyOf(id: Uuid, stored: string): DurableKey {
  const key = documentObjectKey('q', id);
  if (stored !== key) throw new RangeError('unexpected quarantine object key');
  return key;
}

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
        documentId: toUuid(d.id),
        slotGroupId: toUuid(d.slot_group_id),
        documentType: toRequirementCode(d.document_type),
        handling: handlingOf(d.document_type),
        registryVersion: REQUIREMENT_REGISTRY_VERSION,
        mime: d.mime as DocumentMime,
        sizeBytes: Number(d.size_bytes),
        declaredSha256: toSha256Hex(d.sha256),
        quarantineKey: quarantineKeyOf(toUuid(d.id), d.quarantine_blob),
        constraints: {
          max_mb: c.max_mb,
          max_pages: c.max_pages,
          formats: c.formats,
          min_validity_months: c.min_validity_months,
          preserve_pades: c.preserve_pades,
        },
      };
    });
  }

  recordCdr(args: {
    readonly documentId: string;
    readonly inputSha256: string;
    readonly outSha256: string;
    readonly previewSha256: string | null;
  }): Promise<'RECORDED' | 'COLLISION' | 'GONE'> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      // first statement: the hashes go on the row the withdrawal also locks, so a row recorded here is found (and erased) by it
      const owner = await trx
        .updateTable('vault.document')
        .set({ out_sha256: args.outSha256, preview_sha256: args.previewSha256 })
        .where('id', '=', args.documentId)
        .where('validation_status', '=', 'VALIDATING')
        .returning('id')
        .executeTakeFirst();
      if (owner === undefined) return 'GONE';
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

  async recordSandboxText(documentId: string, text: string | null): Promise<boolean> {
    const r = await this.db
      .updateTable('vault.document')
      .set({ extracted_text: text, updated_at: sql`now()` })
      .where('id', '=', documentId)
      .where('validation_status', '=', 'VALIDATING')
      .executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  async noteSandboxFailure(documentId: string): Promise<number> {
    const r = await sql<{ sandbox_failures: number }>`
      UPDATE vault.document SET sandbox_failures = sandbox_failures + 1, updated_at = now()
       WHERE id = ${documentId}::uuid AND validation_status = 'VALIDATING'
   RETURNING sandbox_failures`.execute(this.db);
    return r.rows[0]?.sandbox_failures ?? Number.MAX_SAFE_INTEGER;
  }

  /**
   * The prior verdict on the same bytes, keyed on the hash the SANDBOX measured (`report_json.input_sha256`), never on the client's
   * declared hash: a document whose declaration lied (`INPUT_SHA256_MISMATCH`) must not lend its verdict to the real bytes of that hash.
   */
  async findPrior(
    documentId: string,
    documentType: string,
    verifiedSha256: string,
  ): Promise<PriorDocument | undefined> {
    const r = await sql<{ validation_status: string; report_json: unknown; expires_on: string | null }>`
      SELECT p.validation_status, p.report_json, p.expires_on::text AS expires_on
        FROM vault.document me
        JOIN vault.document p ON p.applicant_id = me.applicant_id
       WHERE me.id = ${documentId}::uuid AND p.id <> me.id
         AND p.document_type = ${documentType}
         AND p.report_json ->> 'input_sha256' = ${verifiedSha256}
         AND p.validation_status IN ('VALIDATED','REJECTED','NEEDS_HUMAN_GLANCE')
       ORDER BY p.created_at DESC LIMIT 1`.execute(this.db);
    const row = r.rows[0];
    if (row === undefined) return undefined;
    const report = row.report_json;
    const reasons =
      typeof report === 'object' &&
      report !== null &&
      'reason_codes' in report &&
      Array.isArray(report.reason_codes)
        ? (report.reason_codes.filter((x): x is string => typeof x === 'string') as DocumentReasonCode[])
        : [];
    return {
      status: row.validation_status as PriorVerdict['status'],
      reasons,
      expiresOn: row.expires_on,
      instructionLanguage: parkedLanguage(report),
      docClass: recordedDocClass(report),
    };
  }

  async effectsPending(documentId: string): Promise<boolean> {
    const r = await this.db
      .selectFrom('vault.document')
      .select('id')
      .where('id', '=', documentId)
      .where('validation_status', '=', 'VALIDATED')
      .where('effects_done_at', 'is', null)
      .executeTakeFirst();
    return r !== undefined;
  }

  async readyApplications(documentId: string): Promise<readonly Uuid[]> {
    const r = await sql<{ id: string }>`
      SELECT DISTINCT a.id
        FROM vault.document d
        JOIN apps.checklist_item c ON c.slot_group_id = d.slot_group_id
        JOIN apps.application a ON a.id = c.application_id
       WHERE d.id = ${documentId}::uuid AND a.status = 'READY_TO_SUBMIT'
       ORDER BY a.id`.execute(this.db);
    return r.rows.map((row) => toUuid(row.id));
  }

  async markEffectsDone(documentId: string): Promise<void> {
    await this.db
      .updateTable('vault.document')
      .set({ effects_done_at: sql`now()` })
      .where('id', '=', documentId)
      .where('validation_status', '=', 'VALIDATED')
      .where('effects_done_at', 'is', null)
      .execute();
  }

  async judgeFacts(documentId: string): Promise<ApplicantFacts> {
    const a = await this.db
      .selectFrom('vault.document as d')
      .innerJoin('identity.applicant as a', 'a.id', 'd.applicant_id')
      .select(['a.dob', 'a.full_name_latin'])
      .where('d.id', '=', documentId)
      .executeTakeFirst();
    return { dob: a?.dob ?? null, fullNameLatin: a?.full_name_latin ?? null };
  }

  async parkExpiry(documentId: Uuid, expiresOn: string | null): Promise<void> {
    await sql`UPDATE vault.document SET expires_on = ${expiresOn}::date
               WHERE id = ${documentId}::uuid AND validation_status = 'VALIDATING'`.execute(this.db);
  }

  async parkInstructionLanguage(documentId: Uuid, language: string | null): Promise<void> {
    await sql`UPDATE vault.document
                 SET report_json = CASE WHEN ${language}::text IS NULL THEN report_json - 'instruction_language'
                                        ELSE report_json || jsonb_build_object('instruction_language', ${language}::text) END
               WHERE id = ${documentId}::uuid AND validation_status = 'VALIDATING'`.execute(this.db);
  }

  async recordMrzHmac(documentId: string, hmac: string): Promise<void> {
    await this.db
      .updateTable('vault.document')
      .set({ icao_mrz_hmac: hmac })
      .where('id', '=', documentId)
      .where('validation_status', '=', 'VALIDATING')
      .execute();
  }

  async referralInput(
    documentId: string,
  ): Promise<{ readonly applicantId: string; readonly icaoMrzHmac: string } | undefined> {
    const r = await this.db
      .selectFrom('vault.document')
      .select(['applicant_id', 'icao_mrz_hmac'])
      .where('id', '=', documentId)
      .where('validation_status', '=', 'VALIDATED')
      .executeTakeFirst();
    if (r === undefined || r.icao_mrz_hmac === null) return undefined;
    return { applicantId: r.applicant_id, icaoMrzHmac: r.icao_mrz_hmac };
  }

  async meterDocument(documentId: string, idempotencyKey: string): Promise<MeterVerdict> {
    const d = await this.db
      .selectFrom('vault.document')
      .select(['applicant_id', 'slot_group_id'])
      .where('id', '=', documentId)
      .executeTakeFirst();
    // a vanished document is not metered: the verdict step that follows finds the row gone
    if (d === undefined) return 'SLOT_CAP';
    return this.meter({
      subsystem: 'DOC_VLM',
      applicantId: d.applicant_id,
      slotGroupId: d.slot_group_id,
      applicationId: null,
      seasonCode: this.seasonCode,
      idempotencyKey,
    });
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
        .select(['validation_status', 'report_json', 'clean_blob', 'preview_blob'])
        .where('id', '=', work.documentId)
        .forUpdate()
        .executeTakeFirst();
      if (doc === undefined) return { applied: false, missing: true };
      // a lost compare-and-set on a row that references no sanitised object: the Art. 9 withdrawal rejected it and dropped every reference (A1 H-4), so the objects this run wrote have no owner
      if (doc.validation_status !== 'VALIDATING')
        return { applied: false, missing: doc.clean_blob === null && doc.preview_blob === null };
      const keep = verdict.status !== 'REJECTED';
      await trx
        .updateTable('vault.document')
        .set({
          validation_status: verdict.status,
          report_json: JSON.stringify({
            reason_codes: verdict.status === 'VALIDATED' ? [] : verdict.reasons,
            // the hash the sandbox MEASURED: the key of the $0 verdict reuse (never the client's declaration)
            input_sha256: facts.inputSha256,
            pages: facts.pages,
            preview_framing: facts.framing,
            doc_class: facts.docClass,
            class_confidence: facts.classConfidence,
            // a PARKED reading (`parkInstructionLanguage`) stays for a VALIDATED verdict and for none else; a stored value is re-checked as a code
            instruction_language: verdict.status === 'VALIDATED' ? parkedLanguage(doc.report_json) : null,
            reused_verdict: facts.reused,
          }),
          // a hash `recordCdr` already wrote stays: a failure verdict carries none and must not orphan the CDR rows
          ...(facts.outSha256 === null ? {} : { out_sha256: facts.outSha256 }),
          ...(facts.previewSha256 === null ? {} : { preview_sha256: facts.previewSha256 }),
          pades_present: facts.padesPresent,
          // the text was persisted by the sandbox step (CAS on VALIDATING); a refused document keeps none, nor the parked zone HMAC
          ...(keep ? {} : { extracted_text: null }),
          ...(verdict.status === 'VALIDATED' ? {} : { icao_mrz_hmac: null }),
          // a PARKED validity date was written by the judging step (`parkExpiry`) and stays; every other verdict has none
          ...(verdict.status === 'VALIDATED' && verdict.expiry === 'PARKED' ? {} : { expires_on: null }),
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
      return { applied: true, missing: false };
    });
  }

  link(documentId: string): Promise<{ readonly readyApplicationIds: readonly Uuid[] }> {
    return runTx(
      this.db,
      'DEFAULT',
      async (trx) => ({
        readyApplicationIds: (await linkValidatedDocumentIn(trx, documentId, this.now())).ready.map(toUuid),
      }),
      { lockTimeoutMs: 5000, retry: { maxAttempts: 3, backoffMs: 20 }, label: 'wf04-link' },
    );
  }
}

/** A claim that was never released (a crashed attempt) stops blocking after this long. */
export const INFLIGHT_TTL_SECONDS = 120;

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
    /** Essay review: claims (document + draft); an unreleased claim younger than {@link INFLIGHT_TTL_SECONDS} refuses with `IN_FLIGHT`. */
    readonly inflightKey?: string;
  },
): Promise<MeterVerdict> {
  return runTx(db, 'DEFAULT', async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${meterLockKey(args.applicantId)})`.execute(trx);
    if (args.inflightKey !== undefined) {
      const running = await sql<{ n: string }>`
        SELECT count(*) AS n FROM vault.metered_call
         WHERE inflight_key = ${args.inflightKey} AND released_at IS NULL
           AND created_at > now() - make_interval(secs => ${INFLIGHT_TTL_SECONDS})`.execute(trx);
      if (Number(running.rows[0]?.n ?? 0) > 0) return 'IN_FLIGHT';
    }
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
        ...(args.inflightKey === undefined ? {} : { inflight_key: args.inflightKey }),
      })
      .execute();
    return 'OK';
  });
}

/** The class a document's report recorded, or null when absent or not a member of the enum (a stored value is re-checked, never trusted). */
function recordedDocClass(report: unknown): DocClass | null {
  const parsed = DocClass.safeParse(
    typeof report === 'object' && report !== null && 'doc_class' in report ? report.doc_class : undefined,
  );
  return parsed.success ? parsed.data : null;
}

/** The language of instruction `parkInstructionLanguage` left in a document's report: a two-letter code, or nothing. */
function parkedLanguage(report: unknown): string | null {
  if (typeof report !== 'object' || report === null) return null;
  const language = (report as Record<string, unknown>)['instruction_language'];
  return typeof language === 'string' && /^[a-z]{2}$/.test(language) ? language : null;
}
