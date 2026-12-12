import { ApiError } from '@prometheus/contracts';
import type { RouteSpec } from '../../../http/context.js';
import { WebhookSignatureError, type EmailWebhooks } from '../app/webhook-service.js';
import { WEBHOOK_BODY_LIMIT_BYTES } from '../domain/svix.js';

/**
 * msg e-mail HTTP surface (TC-19 F-19; the Telegram routes are in telegram-routes.ts):
 *   vendor: POST /webhooks/email/events (Svix-signed Resend delivery events; the signature covers the RAW body)
 *   public: POST /public/unsubscribe/:token (RFC 8058 one-click; the stateless token IS the authorisation, a bad one is a uniform 404)
 */
export function emailRoutes(webhooks: EmailWebhooks): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/webhooks/email/events',
      audience: 'webhook',
      bodyLimitBytes: WEBHOOK_BODY_LIMIT_BYTES,
      handler: async (c) => {
        const raw = await c.req.text();
        try {
          const outcome = await webhooks.handle(raw, {
            id: c.req.header('svix-id'),
            timestamp: c.req.header('svix-timestamp'),
            signature: c.req.header('svix-signature'),
          });
          // Resend / Svix retry every non-2xx: an event that outran the send's own bookkeeping is delivered again (M-A1 H-1)
          if (outcome === 'RETRY_LATER') throw new ApiError('SERVICE_UNAVAILABLE');
          return c.json({ outcome });
        } catch (error) {
          if (error instanceof WebhookSignatureError) throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
          throw error;
        }
      },
    },
    {
      method: 'POST',
      path: '/api/v1/public/unsubscribe/:token',
      audience: 'public',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const token = c.req.param('token');
        if ((await webhooks.unsubscribe(token ?? '')) === 'INVALID') throw new ApiError('NOT_FOUND');
        return c.json({ unsubscribed: true });
      },
    },
  ];
}
