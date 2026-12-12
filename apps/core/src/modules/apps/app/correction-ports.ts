import type { CorrectionFlagCode } from '@prometheus/contracts';

export interface CorrectionView {
  readonly id: string;
  readonly checklist_item_id: string;
  readonly source: 'STUDENT' | 'STAFF';
  readonly flag_code: CorrectionFlagCode;
  readonly status: 'OPEN' | 'VERIFIED' | 'DECLINED' | 'EXPIRED' | 'CLOSED';
  readonly created_at: string;
  readonly expires_at: string;
  readonly resolved_at: string | null;
}

export type OpenCorrectionResult =
  | { readonly kind: 'OPENED'; readonly request: CorrectionView }
  | { readonly kind: 'NOT_FOUND' }
  /** The application is not `SUBMITTED`, or the item is not a submitted SUBMISSION-phase document. */
  | { readonly kind: 'STATE_CONFLICT' }
  | { readonly kind: 'ALREADY_OPEN' }
  | { readonly kind: 'RATE_LIMITED' };

/** Persistence of the student's correction path (FO-T6-2). Every method is one non-commerce transaction, scoped to the principal. */
export interface CorrectionStore {
  open(
    applicantId: string,
    applicationId: string,
    itemId: string,
    flagCode: CorrectionFlagCode,
  ): Promise<OpenCorrectionResult>;
  decline(
    applicantId: string,
    applicationId: string,
    itemId: string,
    requestId: string,
  ): Promise<'DECLINED' | 'NOT_FOUND' | 'STATE_CONFLICT'>;
  /** `undefined` when the application is not the caller's (404). */
  list(applicantId: string, applicationId: string): Promise<readonly CorrectionView[] | undefined>;
}
