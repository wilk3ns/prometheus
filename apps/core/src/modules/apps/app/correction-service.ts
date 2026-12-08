import { ApiError, type CorrectionFlagCode } from '@prometheus/contracts';
import type { CorrectionStore, CorrectionView } from './correction-ports.js';

/**
 * The student's correction path (FO-T6-2): ask to upload a corrected document for a submitted one, or decline to. Nothing here changes the
 * application or its checklist. A foreign id is a 404, never a 403.
 */
export class CorrectionService {
  constructor(private readonly store: CorrectionStore) {}

  async open(
    applicantId: string,
    applicationId: string,
    itemId: string,
    flagCode: CorrectionFlagCode,
  ): Promise<CorrectionView> {
    const r = await this.store.open(applicantId, applicationId, itemId, flagCode);
    switch (r.kind) {
      case 'OPENED':
        return r.request;
      case 'NOT_FOUND':
        throw new ApiError('NOT_FOUND');
      case 'STATE_CONFLICT':
        throw new ApiError(
          'STATE_CONFLICT',
          'a correction needs a submitted application and a submitted document',
        );
      case 'ALREADY_OPEN':
        throw new ApiError('CORRECTION_ALREADY_OPEN');
      case 'RATE_LIMITED':
        throw new ApiError('RATE_LIMITED', 'too many correction requests today', { retryAfterSeconds: 3600 });
    }
  }

  async decline(
    applicantId: string,
    applicationId: string,
    itemId: string,
    requestId: string,
  ): Promise<{ status: 'DECLINED' }> {
    const r = await this.store.decline(applicantId, applicationId, itemId, requestId);
    if (r === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (r === 'STATE_CONFLICT')
      throw new ApiError('STATE_CONFLICT', 'the correction request is no longer open');
    return { status: 'DECLINED' };
  }

  async list(
    applicantId: string,
    applicationId: string,
  ): Promise<{ corrections: readonly CorrectionView[] }> {
    const rows = await this.store.list(applicantId, applicationId);
    if (rows === undefined) throw new ApiError('NOT_FOUND');
    return { corrections: rows };
  }
}
