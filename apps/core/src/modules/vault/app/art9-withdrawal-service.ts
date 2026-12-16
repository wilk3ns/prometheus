import { ApiError, type Art9WithdrawResponse } from '@prometheus/contracts';
import type { IdGen } from '@prometheus/kernel';

/**
 * What the database says about one withdrawal request: done (how many documents it addressed and the latest withdrawal instant among them, the first instant of each on a replay; `null` when the
 * student has no health document at all), or the one document asked for is not the caller's / holds no health consent.
 */
export type Art9WithdrawalOutcome =
  | { readonly kind: 'WITHDRAWN'; readonly withdrawnAt: Date | null; readonly count: number }
  | { readonly kind: 'NOT_FOUND' };

/**
 * Persistence of the withdrawal: ONE transaction over `app_core` (the applicant and the applications locked, the definer once per document in ascending id order, the checklist reopened, the
 * back-office told about a submitted application). `documentId` absent means every document of the applicant that carries an Art. 9 consent.
 */
export interface Art9WithdrawalStore {
  withdraw(input: {
    readonly applicantId: string;
    readonly documentId: string | undefined;
    readonly newConsentId: () => string;
  }): Promise<Art9WithdrawalOutcome>;
}

export interface Art9WithdrawalDeps {
  readonly store: Art9WithdrawalStore;
  readonly ids: IdGen;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * `POST /api/v1/me/consents/art9-health/withdraw` (T8 P8a, A1 H-4): the student's own, one-step withdrawal of the GDPR Art. 9 consent, of one upload or of all of them. All the erasing is the
 * database definer's (`vault.withdraw_art9_upload`); this service owns the ownership answer (another student's document is the same 404 as an unknown one) and the ids of the append-only consent
 * rows. Idempotent: the definer answers the first withdrawal's instant again, writing nothing. The log line carries counts and no document facts.
 */
export class Art9WithdrawalService {
  constructor(private readonly d: Art9WithdrawalDeps) {}

  async withdraw(applicantId: string, documentId: string | undefined): Promise<Art9WithdrawResponse> {
    const out = await this.d.store.withdraw({
      applicantId,
      documentId,
      newConsentId: () => this.d.ids.next(),
    });
    if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    this.d.log({
      event: 'ART9_CONSENT_WITHDRAWN',
      severity: 'P3',
      scope: documentId === undefined ? 'ALL' : 'ONE',
      count: out.count,
    });
    return {
      withdrawn_at: out.withdrawnAt === null ? null : out.withdrawnAt.toISOString(),
      withdrawn_count: out.count,
    };
  }
}
