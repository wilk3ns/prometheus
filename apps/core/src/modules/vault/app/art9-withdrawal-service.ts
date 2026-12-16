import { ApiError, type Art9WithdrawResponse } from '@prometheus/contracts';
import type { IdGen } from '@prometheus/kernel';

/** What the database says about one withdrawal: done (the instant of the withdrawal row, the first one on a replay), or the document is not the caller's / holds no health consent. */
export type Art9WithdrawalOutcome =
  { readonly kind: 'WITHDRAWN'; readonly withdrawnAt: Date } | { readonly kind: 'NOT_FOUND' };

/** Persistence of the withdrawal: ONE transaction over `app_core` (the applicant's applications locked, the definer, the checklist reopened). */
export interface Art9WithdrawalStore {
  withdraw(input: {
    readonly applicantId: string;
    readonly documentId: string;
    readonly consentId: string;
  }): Promise<Art9WithdrawalOutcome>;
}

export interface Art9WithdrawalDeps {
  readonly store: Art9WithdrawalStore;
  readonly ids: IdGen;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * `POST /api/v1/me/consents/art9-health/withdraw` (T8 P8a, A1 H-4): the student's own, one-step withdrawal of the GDPR Art. 9 consent of one upload. All the erasing is the database definer's
 * (`vault.withdraw_art9_upload`); this service owns the ownership answer (another student's document is the same 404 as an unknown one) and the id of the append-only consent row. Idempotent: the
 * definer answers the first withdrawal's instant again, writing nothing. The log line carries ids and no document facts.
 */
export class Art9WithdrawalService {
  constructor(private readonly d: Art9WithdrawalDeps) {}

  async withdraw(applicantId: string, documentId: string): Promise<Art9WithdrawResponse> {
    const out = await this.d.store.withdraw({ applicantId, documentId, consentId: this.d.ids.next() });
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    this.d.log({ event: 'ART9_CONSENT_WITHDRAWN', severity: 'P3', documentId });
    return { withdrawn_at: out.withdrawnAt.toISOString() };
  }
}
