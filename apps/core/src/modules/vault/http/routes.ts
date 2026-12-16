import {
  ApiError,
  Art9WithdrawRequest,
  ConfirmRequest,
  EssayReviewRequest,
  UploadUrlRequest,
} from '@prometheus/contracts';
import { pathId, readBody } from '../../../http/body.js';
import { principal, replayPick, type RouteSpec } from '../../../http/context.js';
import type { Art9WithdrawalService } from '../app/art9-withdrawal-service.js';
import type { DocumentService } from '../app/document-service.js';
import type { EssayService } from '../app/essay-service.js';
import type { HandoverService } from '../app/handover-service.js';

/**
 * Vault HTTP surface (ENG-T5 5.2, 5.3), all `aud=app`, profile-gated, scoped to the caller (a foreign id is 404):
 *   POST /api/v1/documents/upload-url         presigned PUT into `quarantine` (<= 5 min, <= 15 MiB, type + size signed)
 *   POST /api/v1/documents/:id/confirm        202, starts WF-04
 *   GET  /api/v1/documents/:id                status + a <= 5 min `clean-vault` link
 *   POST /api/v1/documents/:id/essay-review   `feature.essay_review` (503 when off), 429 ESSAY_REVIEW_CAP_REACHED
 *   GET  /api/v1/essay-reviews/:id
 *   POST /api/v1/handover/archive             Stage 8 clean handover ZIP: 201 with a <= 5 min `exports` link, 3 per hour (503 without the object store)
 * Upload and download links are bearer secrets: a replayed response never stores them (an upload slot is created again).
 */
export function vaultRoutes(
  documents: DocumentService,
  essays: EssayService,
  handover: HandoverService | undefined,
): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/documents/upload-url',
      audience: 'app',
      handler: async (c) =>
        c.json(await documents.uploadUrl(principal(c).applicantId, await readBody(c, UploadUrlRequest)), 201),
    },
    {
      method: 'POST',
      path: '/api/v1/documents/:id/confirm',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('document_id', 'status'),
      handler: async (c) =>
        c.json(
          await documents.confirm(
            principal(c).applicantId,
            pathId(c, 'id'),
            await readBody(c, ConfirmRequest),
          ),
          202,
        ),
    },
    {
      method: 'GET',
      path: '/api/v1/documents/:id',
      audience: 'app',
      handler: async (c) => c.json(await documents.get(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/documents/:id/essay-review',
      audience: 'app',
      // a retried request must not re-spend: the stored view is the review's ids only, hydrated from the row on replay
      idempotent: true,
      replayView: replayPick('id', 'document_id', 'application_id'),
      replayHydrate: async (c, view) => {
        const id = typeof view['id'] === 'string' ? view['id'] : '';
        return { ...(await essays.get(principal(c).applicantId, id)) };
      },
      handler: async (c) => {
        const body = await readBody(c, EssayReviewRequest);
        const r = await essays.review(principal(c).applicantId, pathId(c, 'id'), body.application_id);
        return c.json(r.view, r.created ? 201 : 200);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/essay-reviews/:id',
      audience: 'app',
      handler: async (c) => c.json(await essays.get(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/handover/archive',
      audience: 'app',
      // the download link is a bearer secret: a replayed response must not store one, so the route is not idempotency-keyed; the 3/h limit bounds retries
      handler: async (c) => {
        if (handover === undefined)
          throw new ApiError('SERVICE_UNAVAILABLE', 'the handover archive is not composed');
        const r = await handover.archive(principal(c).applicantId);
        c.header('Cache-Control', 'no-store');
        return c.json(r, 201);
      },
    },
  ];
}

/**
 * `POST /api/v1/me/consents/art9-health/withdraw` (T8 P8a, A1 H-4): the student's own withdrawal of the Art. 9 consent of one health upload; `200 { withdrawn_at }`, idempotent, another student's document
 * (or one without health consent) is 404. It needs the database only, so it is served even where the object store is not composed (the erasure it triggers is queued in the database and drained later).
 * It is exempt from the profile gate: withdrawing a consent must never wait on a completed profile.
 */
export function art9WithdrawalRoutes(withdrawal: Art9WithdrawalService): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/me/consents/art9-health/withdraw',
      audience: 'app',
      handler: async (c) => {
        const body = await readBody(c, Art9WithdrawRequest);
        c.header('Cache-Control', 'no-store');
        return c.json(await withdrawal.withdraw(principal(c).applicantId, body.document_id));
      },
    },
  ];
}
