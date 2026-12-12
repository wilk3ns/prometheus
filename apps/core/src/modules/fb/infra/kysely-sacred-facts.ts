import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { SacredFactsPort, SubjectOwnershipPort } from '../app/ports.js';
import type { SacredFacts } from '../domain/sacred-path.js';
import type { FeedbackSubjectType } from '@prometheus/contracts';

/**
 * The sacred-path facts of one applicant, read from their own rows in one statement (reads only). `prePaid`: no order has ever been paid;
 * `scenarioAOrRefund`: an order line is credited-ineligible or waiting for a refund, or an order was refunded or disputed.
 */
export class KyselySacredFacts implements SacredFactsPort {
  constructor(private readonly db: Database) {}

  async read(applicantId: string, now: Date): Promise<Omit<SacredFacts, 'afterServerError'>> {
    const r = (
      await sql<{
        deadline_panic: boolean;
        pre_paid: boolean;
        scenario_a_or_refund: boolean;
        day0_rejected: boolean;
      }>`
        SELECT
          EXISTS (SELECT 1 FROM apps.application a
                   WHERE a.applicant_id = ${applicantId}::uuid AND a.closed_at IS NULL AND a.submitted_at IS NULL
                     AND a.official_deadline_at > ${now} AND a.official_deadline_at <= ${now}::timestamptz + interval '72 hours') AS deadline_panic,
          NOT EXISTS (SELECT 1 FROM commerce."order" o
                       WHERE o.applicant_id = ${applicantId}::uuid
                         AND o.status IN ('PAID','PARTIALLY_REFUNDED','REFUNDED','DISPUTED')) AS pre_paid,
          (EXISTS (SELECT 1 FROM commerce.order_item i JOIN commerce."order" o ON o.id = i.order_id
                    WHERE o.applicant_id = ${applicantId}::uuid AND i.item_status IN ('CREDITED_INELIGIBLE','REFUND_PENDING'))
           OR EXISTS (SELECT 1 FROM commerce."order" o
                       WHERE o.applicant_id = ${applicantId}::uuid AND o.status IN ('PARTIALLY_REFUNDED','REFUNDED','DISPUTED'))) AS scenario_a_or_refund,
          EXISTS (SELECT 1 FROM apps.application a
                   WHERE a.applicant_id = ${applicantId}::uuid AND a.decision_outcome = 'REJECTED'
                     AND a.decided_at > ${now}::timestamptz - interval '24 hours') AS day0_rejected`.execute(
        this.db,
      )
    ).rows[0];
    return {
      deadlinePanic: r?.deadline_panic === true,
      // no row at all fails closed: nothing is asked
      prePaid: r?.pre_paid !== false,
      scenarioAOrRefund: r?.scenario_a_or_refund !== false,
      day0Rejected: r?.day0_rejected === true,
    };
  }
}

const OWNER_OF: Readonly<Record<FeedbackSubjectType, (a: string, t: string) => ReturnType<typeof sql>>> = {
  COUNSELOR_REPLY: (a, t) =>
    sql`SELECT 1 FROM msg.conversation_message WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid AND direction = 'OUTBOUND_AI'`,
  DOC_VERDICT: (a, t) =>
    sql`SELECT 1 FROM vault.document WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
  ESSAY_REVIEW: (a, t) =>
    sql`SELECT 1 FROM vault.essay_review WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
  BLUEPRINT: (a, t) =>
    sql`SELECT 1 FROM apps.application WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
  MATCH_RESULT: (a, t) =>
    sql`SELECT 1 FROM matching.eligibility_match WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
  VOICE_INTAKE: (a, t) =>
    sql`SELECT 1 FROM intake.intake_session WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
  CHECKOUT: (a, t) => sql`SELECT 1 FROM commerce."order" WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
  PARENT_PAY: (a, t) =>
    sql`SELECT 1 FROM commerce."order" WHERE id = ${t}::uuid AND applicant_id = ${a}::uuid`,
};

/** A subject belongs to an applicant when the row it names carries that applicant id: one lookup per subject type, nothing else. */
export class KyselySubjectOwnership implements SubjectOwnershipPort {
  constructor(private readonly db: Database) {}

  async owns(applicantId: string, subjectType: FeedbackSubjectType, targetId: string): Promise<boolean> {
    const rows = (await OWNER_OF[subjectType](applicantId, targetId).execute(this.db)).rows;
    return rows.length > 0;
  }
}
