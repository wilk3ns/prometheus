import { pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { handlingOf, isAdminArt9Locked } from '../../domain/requirement-handling.js';
import { linkValidatedDocumentIn } from '../document-link.js';

export interface AdminDocumentFacts {
  readonly id: string;
  readonly applicantId: string;
  readonly documentType: string;
  readonly validationStatus: string;
  readonly reasonCodes: readonly string[];
  readonly mime: string;
  readonly sizeBytes: number;
  readonly padesPresent: boolean;
  readonly cleanKey: string | null;
  readonly art9: boolean;
}

export type AdminDocumentOverride =
  | {
      readonly kind: 'APPLIED';
      readonly status: 'VALIDATED' | 'REJECTED';
      readonly checklistValidated: number;
    }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly code: AdminOverrideRefusal };

/** The refusals of the definer that are about the DOCUMENT: its state, and the three Article 9 walls the database re-proves (role, break-glass grant, active consent). */
export type AdminOverrideRefusal =
  | 'STATE'
  | 'NO_CLEAN_OBJECT'
  | 'ART9_ROLE_FORBIDDEN'
  | 'ART9_BREAK_GLASS_REQUIRED'
  | 'ART9_CONSENT_NOT_ACTIVE';

const ART9_REFUSALS: readonly AdminOverrideRefusal[] = [
  'ART9_ROLE_FORBIDDEN',
  'ART9_BREAK_GLASS_REQUIRED',
  'ART9_CONSENT_NOT_ACTIVE',
];

/**
 * The vault's side of the admin plane (ENG-T6 section 6 M3), called INSIDE the admin transaction. `facts` classifies a document as Art. 9 health data by the REQUIREMENT
 * REGISTRY (`handlingOf` on the slot's requirement code: never a guess from the document), the same rule the upload gate and the model firewall use. `override` calls the 0024
 * definer (the step-up proof, the state rule), then, for an approval, links the document exactly as the pipeline's own `link` does: with the applicant's applications locked
 * FIRST in ascending order (the Stage 6 `decision` path takes applications before documents, so this order closes no cycle).
 */
export class KyselyDocumentAdmin {
  constructor(private readonly now: () => Date) {}

  async facts(tx: TxScope, documentId: string): Promise<AdminDocumentFacts | undefined> {
    const row = await toKysely(tx)
      .selectFrom('vault.document as d')
      .innerJoin('apps.slot_group as g', 'g.id', 'd.slot_group_id')
      .select([
        'd.id',
        'd.applicant_id',
        'd.document_type',
        'd.validation_status',
        'd.report_json',
        'd.mime',
        'd.size_bytes',
        'd.pades_present',
        'd.clean_blob',
        'g.requirement_code',
      ])
      .where('d.id', '=', documentId)
      .executeTakeFirst();
    if (row === undefined) return undefined;
    const report: unknown = row.report_json;
    return {
      id: row.id,
      applicantId: row.applicant_id,
      documentType: row.document_type,
      validationStatus: row.validation_status,
      reasonCodes:
        typeof report === 'object' &&
        report !== null &&
        'reason_codes' in report &&
        Array.isArray(report.reason_codes)
          ? report.reason_codes.filter((x): x is string => typeof x === 'string')
          : [],
      mime: row.mime,
      sizeBytes: Number(row.size_bytes),
      padesPresent: row.pades_present,
      cleanKey: row.clean_blob,
      // fail closed: an UNCLASSIFIED code is locked like health data. This is the early answer of the route (and the disclosure's); the same lock is re-proven in the database by
      // `vault.api_override_document` (T8 P8a: role, break-glass grant, active consent), whose classifier a parity test keeps equal to the registry.
      art9: isAdminArt9Locked(handlingOf(row.requirement_code)),
    };
  }

  async override(
    tx: TxScope,
    input: {
      readonly documentId: string;
      readonly decision: 'APPROVE' | 'REJECT';
      readonly adminId: string;
      readonly challengeSha256: string;
      /** The reason the admin SIGNED: the definer recomputes the step-up payload hash from it (F-7). */
      readonly reason: string;
    },
  ): Promise<AdminDocumentOverride> {
    const trx = toKysely(tx);
    const doc = await trx
      .selectFrom('vault.document')
      .select('applicant_id')
      .where('id', '=', input.documentId)
      .executeTakeFirst();
    if (doc === undefined) return { kind: 'NOT_FOUND' };
    // L4 (applications ascending) before the document row the definer locks
    await trx
      .selectFrom('apps.application')
      .select('id')
      .where('applicant_id', '=', doc.applicant_id)
      .orderBy('id')
      .forUpdate()
      .execute();
    try {
      await sql`SELECT vault.api_override_document(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.documentId}::uuid, ${input.decision}, ${input.reason})`.execute(
        trx,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (pgErrorCode(error) === '42501') {
        const art9 = ART9_REFUSALS.find((code) => message.includes(code));
        if (art9 !== undefined) return { kind: 'REFUSED', code: art9 };
      }
      if (pgErrorCode(error) === '55000')
        return {
          kind: 'REFUSED',
          code: message.includes('OVERRIDE_NO_CLEAN_OBJECT') ? 'NO_CLEAN_OBJECT' : 'STATE',
        };
      if (pgErrorCode(error) === 'P0002') return { kind: 'NOT_FOUND' };
      throw error;
    }
    if (input.decision === 'REJECT') return { kind: 'APPLIED', status: 'REJECTED', checklistValidated: 0 };
    const linked = await linkValidatedDocumentIn(trx, input.documentId, this.now());
    return { kind: 'APPLIED', status: 'VALIDATED', checklistValidated: linked.validated };
  }
}
