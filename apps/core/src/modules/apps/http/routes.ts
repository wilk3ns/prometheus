import {
  DecisionRequest,
  MarkSubmittedRequest,
  OpenCorrectionRequest,
  RemindersRequest,
} from '@prometheus/contracts';
import { pathId, readBody } from '../../../http/body.js';
import { principal, replayPick, type RouteSpec } from '../../../http/context.js';
import type { CorrectionService } from '../app/correction-service.js';
import type { Stage6Service } from '../app/stage6-service.js';

/**
 * Stage 6 guided self-submission (ENG-T5 5.4), all `aud=app`, profile-gated, scoped to the caller (a foreign id is 404):
 *   GET   /api/v1/applications, GET /api/v1/applications/:id        read only; NEVER sets `swap_locked_at`
 *   POST  /api/v1/applications/:id/submission-pack  (Idempotency-Key)  sets `swap_locked_at`, returns the manifest + 5 min links
 *   POST  /api/v1/applications/:id/checklist/:itemId/corrections (+ /:cid/decline, GET /corrections)  FO-T6-2 corrected documents
 *   POST  /api/v1/applications/:id/mark-submitted   (Idempotency-Key)  WORM `STAGE6_SUBMITTED`
 *   PATCH /api/v1/applications/:id/reminders
 *   POST  /api/v1/applications/:id/decision         (Idempotency-Key)
 * Download links are bearer secrets: a replayed response re-issues them, it never stores them.
 */
export function applicationRoutes(service: Stage6Service, corrections: CorrectionService): RouteSpec[] {
  return [
    {
      method: 'GET',
      path: '/api/v1/applications',
      audience: 'app',
      handler: async (c) => c.json(await service.list(principal(c).applicantId)),
    },
    {
      method: 'GET',
      path: '/api/v1/applications/:id',
      audience: 'app',
      handler: async (c) => c.json(await service.get(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/applications/:id/submission-pack',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('application_id', 'swap_locked_at'),
      replayHydrate: async (c) => service.submissionPack(principal(c).applicantId, pathId(c, 'id')),
      handler: async (c) => c.json(await service.submissionPack(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/applications/:id/mark-submitted',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('application_id', 'status', 'submitted_at', 'portal_check_scheduled'),
      handler: async (c) =>
        c.json(
          await service.markSubmitted(
            principal(c).applicantId,
            pathId(c, 'id'),
            await readBody(c, MarkSubmittedRequest),
            {
              clientIp: c.get('clientIp') ?? null,
              userAgent: c.req.header('user-agent')?.slice(0, 512) ?? null,
            },
          ),
        ),
    },
    {
      method: 'PATCH',
      path: '/api/v1/applications/:id/reminders',
      audience: 'app',
      handler: async (c) =>
        c.json(
          await service.setReminders(
            principal(c).applicantId,
            pathId(c, 'id'),
            (await readBody(c, RemindersRequest)).portal_reminders_enabled,
          ),
        ),
    },
    {
      // FO-T6-2: the student asks to upload a corrected document for a submitted one (the application stays SUBMITTED)
      method: 'POST',
      path: '/api/v1/applications/:id/checklist/:itemId/corrections',
      audience: 'app',
      idempotent: true,
      replayView: replayPick(
        'id',
        'checklist_item_id',
        'source',
        'flag_code',
        'status',
        'created_at',
        'expires_at',
        'resolved_at',
      ),
      handler: async (c) =>
        c.json(
          await corrections.open(
            principal(c).applicantId,
            pathId(c, 'id'),
            pathId(c, 'itemId'),
            (await readBody(c, OpenCorrectionRequest)).flag_code,
          ),
          201,
        ),
    },
    {
      method: 'POST',
      path: '/api/v1/applications/:id/checklist/:itemId/corrections/:cid/decline',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('status'),
      handler: async (c) =>
        c.json(
          await corrections.decline(
            principal(c).applicantId,
            pathId(c, 'id'),
            pathId(c, 'itemId'),
            pathId(c, 'cid'),
          ),
        ),
    },
    {
      method: 'GET',
      path: '/api/v1/applications/:id/corrections',
      audience: 'app',
      handler: async (c) => c.json(await corrections.list(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/applications/:id/decision',
      audience: 'app',
      idempotent: true,
      replayView: replayPick('application_id', 'status', 'decision_outcome', 'purge_after'),
      handler: async (c) =>
        c.json(
          await service.decide(
            principal(c).applicantId,
            pathId(c, 'id'),
            (await readBody(c, DecisionRequest)).decision_outcome,
          ),
        ),
    },
  ];
}
