import {
  DismissFeedbackRequest,
  EnrichFeedbackRequest,
  FeedbackEligibilityRequest,
  ImplicitSignalRequest,
  ParentFeedbackRequest,
  ParentFeedbackStartRequest,
  SubmitFeedbackRequest,
} from '@prometheus/contracts';
import { getCookie, setCookie } from 'hono/cookie';
import { pathId, readBody } from '../../../http/body.js';
import { principal, type RouteSpec } from '../../../http/context.js';
import type { FeedbackService } from '../app/feedback-service.js';
import type { StoredFeedback } from '../app/ports.js';
import { PARENT_COOKIE, PARENT_TOKEN_TTL_SECONDS } from '../domain/parent-token.js';

const BODY_LIMIT = 4 * 1024;

const feedbackView = (f: StoredFeedback) => ({
  id: f.id,
  subject_type: f.subjectType,
  target_id: f.targetId,
  surface_code: f.surfaceCode,
  sentiment: f.sentiment,
  reason_codes: f.reasonCodes,
  comment: f.commentRedacted,
  created_at: f.createdAt.toISOString(),
});

/**
 * `/api/v1/feedback/*` (ENG-T6 5.2). The student routes are `aud=app`: the applicant is the principal and no body names one. The two parent
 * routes are `pay` routes (no student session): the first turns the parent's own pay-link token into a 15-minute, single-use, `HttpOnly; Secure;
 * SameSite=Strict` cookie, the second spends it (410 on a replay).
 */
export function feedbackRoutes(service: FeedbackService): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/feedback/eligibility',
      audience: 'app',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const { applicantId, sessionId } = principal(c);
        return c.json(
          await service.eligibility(applicantId, sessionId, await readBody(c, FeedbackEligibilityRequest)),
        );
      },
    },
    {
      method: 'POST',
      path: '/api/v1/feedback',
      audience: 'app',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const { applicantId } = principal(c);
        return c.json(await service.submit(applicantId, await readBody(c, SubmitFeedbackRequest)), 201);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/feedback/dismiss',
      audience: 'app',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const { applicantId } = principal(c);
        await service.dismiss(applicantId, (await readBody(c, DismissFeedbackRequest)).prompt);
        return c.body(null, 204);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/feedback/implicit',
      audience: 'app',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const { applicantId } = principal(c);
        await service.implicit(applicantId, await readBody(c, ImplicitSignalRequest));
        return c.body(null, 204);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/feedback/:id',
      audience: 'app',
      handler: async (c) =>
        c.json(feedbackView(await service.get(principal(c).applicantId, pathId(c, 'id')))),
    },
    {
      method: 'PATCH',
      path: '/api/v1/feedback/:id',
      audience: 'app',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const { applicantId } = principal(c);
        const body = await readBody(c, EnrichFeedbackRequest);
        return c.json(feedbackView(await service.enrich(applicantId, pathId(c, 'id'), body)));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/feedback/parent/start',
      audience: 'pay',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const body = await readBody(c, ParentFeedbackStartRequest);
        const token = await service.startParent(c.get('clientIp') ?? 'unknown', body.token);
        setCookie(c, PARENT_COOKIE, token, {
          httpOnly: true,
          secure: true,
          sameSite: 'Strict',
          path: '/api/v1/feedback/parent',
          maxAge: PARENT_TOKEN_TTL_SECONDS,
        });
        return c.body(null, 204);
      },
    },
    {
      method: 'POST',
      path: '/api/v1/feedback/parent',
      audience: 'pay',
      bodyLimitBytes: BODY_LIMIT,
      handler: async (c) => {
        const body = await readBody(c, ParentFeedbackRequest);
        const stored = await service.submitParent(
          c.get('clientIp') ?? 'unknown',
          getCookie(c, PARENT_COOKIE),
          body,
        );
        // the cookie is spent: it is cleared whatever the browser does next
        setCookie(c, PARENT_COOKIE, '', {
          httpOnly: true,
          secure: true,
          sameSite: 'Strict',
          path: '/api/v1/feedback/parent',
          maxAge: 0,
        });
        return c.json(stored, 201);
      },
    },
  ];
}
