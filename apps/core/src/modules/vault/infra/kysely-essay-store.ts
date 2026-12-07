import type { EssayComment, EssayReviewView } from '@prometheus/contracts';
import { EssayComment as EssayCommentSchema } from '@prometheus/contracts';
import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { z } from 'zod';
import type { EssayStore, EssaySubject } from '../app/essay-service.js';
import { ESSAY_PROMPT_VERSION } from '../app/essay-service.js';
import type { MeterVerdict } from '../domain/metering.js';
import { meterIn } from './kysely-validation-store.js';

const Comments = z.array(EssayCommentSchema);
const Overall = z.array(z.string());

/** `vault.essay_review` over `app_core`: comments only, never a copy of the draft (the hash identifies it). */
export class KyselyEssayStore implements EssayStore {
  constructor(
    private readonly db: Database,
    private readonly seasonCode: string,
  ) {}

  async subject(
    applicantId: string,
    documentId: string,
    applicationId: string,
  ): Promise<EssaySubject | undefined> {
    const r = await this.db
      .selectFrom('vault.document as d')
      .innerJoin('apps.checklist_item as c', 'c.slot_group_id', 'd.slot_group_id')
      .innerJoin('apps.application as a', 'a.id', 'c.application_id')
      .innerJoin('wiki.program as g', 'g.id', 'a.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'g.university_id')
      .select([
        'd.document_type',
        'd.validation_status',
        'd.extracted_text',
        'a.id as application_id',
        'a.program_id',
        'a.admission_season',
        'g.name_en as program_name',
        'g.degree_level',
        'u.name_en as university_name',
      ])
      .where('d.id', '=', documentId)
      .where('d.applicant_id', '=', applicantId)
      .where('a.id', '=', applicationId)
      .where('a.applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (r === undefined) return undefined;
    return {
      documentType: r.document_type,
      status: r.validation_status,
      extractedText: r.extracted_text,
      applicantId,
      applicationId: r.application_id,
      programme: {
        university: r.university_name,
        programme: r.program_name,
        degree_level: r.degree_level,
        admission_season: r.admission_season,
      },
    };
  }

  async existing(documentId: string, draftSha256: string): Promise<EssayReviewView | undefined> {
    const r = await this.db
      .selectFrom('vault.essay_review')
      .selectAll()
      .where('document_id', '=', documentId)
      .where('draft_sha256', '=', draftSha256)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return r === undefined ? undefined : toView(r);
  }

  meter(subject: EssaySubject, idempotencyKey: string, inflightKey: string): Promise<MeterVerdict> {
    return meterIn(this.db, {
      subsystem: 'ESSAY_REVIEW',
      applicantId: subject.applicantId,
      slotGroupId: null,
      applicationId: subject.applicationId,
      seasonCode: this.seasonCode,
      idempotencyKey,
      inflightKey,
    });
  }

  async release(idempotencyKey: string): Promise<void> {
    await this.db
      .updateTable('vault.metered_call')
      .set({ released_at: sql`now()` })
      .where('idempotency_key', '=', idempotencyKey)
      .execute();
  }

  async save(args: {
    readonly id: string;
    readonly documentId: string;
    readonly applicantId: string;
    readonly applicationId: string;
    readonly draftSha256: string;
    readonly comments: readonly EssayComment[];
    readonly overall: readonly string[];
  }): Promise<EssayReviewView> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      // one successful review per (document, draft): a concurrent twin that got past the in-flight claim returns the winner's view
      const row = await trx
        .insertInto('vault.essay_review')
        .onConflict((oc) => oc.columns(['document_id', 'draft_sha256']).doNothing())
        .values({
          id: args.id,
          document_id: args.documentId,
          applicant_id: args.applicantId,
          application_id: args.applicationId,
          draft_sha256: args.draftSha256,
          comments_json: JSON.stringify(args.comments),
          overall_json: JSON.stringify(args.overall),
          prompt_version: ESSAY_PROMPT_VERSION,
        })
        .returningAll()
        .executeTakeFirst();
      if (row !== undefined) return toView(row);
      const winner = await trx
        .selectFrom('vault.essay_review')
        .selectAll()
        .where('document_id', '=', args.documentId)
        .where('draft_sha256', '=', args.draftSha256)
        .executeTakeFirstOrThrow();
      return toView(winner);
    });
  }

  async get(applicantId: string, reviewId: string): Promise<EssayReviewView | undefined> {
    const r = await this.db
      .selectFrom('vault.essay_review')
      .selectAll()
      .where('id', '=', reviewId)
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined ? undefined : toView(r);
  }
}

function toView(r: {
  id: string;
  document_id: string;
  application_id: string | null;
  comments_json: unknown;
  overall_json: unknown;
  created_at: Date;
}): EssayReviewView {
  return {
    id: r.id,
    document_id: r.document_id,
    application_id: r.application_id,
    comments: Comments.parse(r.comments_json),
    overall: Overall.parse(r.overall_json),
    created_at: r.created_at.toISOString(),
  };
}
