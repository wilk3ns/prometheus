import {
  ChatTurnRequest,
  IntentRouteRequest,
  PatchSlotsRequest,
  StartSessionRequest,
  VoiceToolCall,
} from '@prometheus/contracts';
import { pathId, readBody } from '../../../http/body.js';
import { principal, type RouteSpec } from '../../../http/context.js';
import type { IntakeService } from '../app/intake-service.js';
import type { VoiceWebhooks } from '../app/voice-webhooks.js';

/** `/api/v1/intake/*` (gated) and `/api/v1/webhooks/elevenlabs/*` (vendor-authenticated) — ENG-T3 §4. */
export const TOOL_SECRET_HEADER = 'x-prometheus-tool-secret';
export const POST_CALL_SIGNATURE_HEADER = 'elevenlabs-signature';

export function intakeRoutes(intake: IntakeService, webhooks: VoiceWebhooks): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/intake/intent-route',
      audience: 'app',
      handler: async (c) =>
        c.json(await intake.intentRoute(principal(c).applicantId, await readBody(c, IntentRouteRequest))),
    },
    {
      method: 'POST',
      path: '/api/v1/intake/sessions',
      audience: 'app',
      idempotent: true,
      handler: async (c) => {
        const body = await readBody(c, StartSessionRequest);
        const out = await intake.startSession(principal(c).applicantId, body, c.get('clientIp'));
        return c.json(out.body, out.status);
      },
    },
    {
      method: 'GET',
      path: '/api/v1/intake/sessions/:id',
      audience: 'app',
      handler: async (c) => c.json(await intake.sessionView(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/intake/sessions/:id/messages',
      audience: 'app',
      idempotent: true,
      handler: async (c) => {
        const id = pathId(c, 'id');
        const body = await readBody(c, ChatTurnRequest);
        const turnKey = (c.req.header('idempotency-key') ?? '').toLowerCase();
        return c.json(await intake.chatTurn(principal(c).applicantId, id, body.text, turnKey));
      },
    },
    {
      method: 'PATCH',
      path: '/api/v1/intake/sessions/:id/slots',
      audience: 'app',
      handler: async (c) => {
        const id = pathId(c, 'id');
        const body = await readBody(c, PatchSlotsRequest);
        return c.json(await intake.patchSlots(principal(c).applicantId, id, body.slots));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/intake/sessions/:id/complete',
      audience: 'app',
      idempotent: true,
      handler: async (c) => c.json(await intake.complete(principal(c).applicantId, pathId(c, 'id'))),
    },
    {
      method: 'POST',
      path: '/api/v1/webhooks/elevenlabs/tools/:tool',
      audience: 'webhook',
      handler: async (c) => {
        const body = await readBody(c, VoiceToolCall);
        return c.json(await webhooks.tool(c.req.param('tool') ?? '', c.req.header(TOOL_SECRET_HEADER), body));
      },
    },
    {
      method: 'POST',
      path: '/api/v1/webhooks/elevenlabs/post-call',
      audience: 'webhook',
      bodyLimitBytes: 2 * 1024 * 1024,
      handler: async (c) => {
        // the HMAC covers the RAW body: read it once, verify, then parse
        const raw = await c.req.text();
        return c.json(await webhooks.postCall(raw, c.req.header(POST_CALL_SIGNATURE_HEADER)));
      },
    },
  ];
}
