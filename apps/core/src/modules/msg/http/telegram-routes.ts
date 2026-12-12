import { z } from 'zod';
import { ApiError } from '@prometheus/contracts';
import { principal, type RouteSpec } from '../../../http/context.js';
import { readBody } from '../../../http/body.js';
import type { TelegramBot } from '../app/telegram-service.js';
import type { UploadLinks } from '../app/upload-links.js';
import { TELEGRAM_WEBHOOK_BODY_LIMIT_BYTES, verifySecretToken } from '../domain/telegram-secret.js';

const RedeemRequest = z.strictObject({ token: z.string().min(1).max(128) });

/**
 * Telegram HTTP surface (TC-19 F-26 / F-18):
 *   vendor: POST /webhooks/telegram (the secret-token header is the authentication; the body is capped at 256 KB)
 *   app:    POST /vault/upload-links/redeem (a signed-in applicant redeems their OWN single-use link)
 */
export function telegramRoutes(deps: {
  readonly bot: TelegramBot;
  readonly uploadLinks: UploadLinks;
  readonly webhookSecret: string;
}): RouteSpec[] {
  return [
    {
      method: 'POST',
      path: '/api/v1/webhooks/telegram',
      audience: 'webhook',
      bodyLimitBytes: TELEGRAM_WEBHOOK_BODY_LIMIT_BYTES,
      handler: async (c) => {
        if (!verifySecretToken(deps.webhookSecret, c.req.header('x-telegram-bot-api-secret-token')))
          throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
        let update: unknown;
        try {
          update = JSON.parse(await c.req.text());
        } catch {
          throw new ApiError('VALIDATION_FAILED', 'body must be JSON');
        }
        return c.json({ outcome: await deps.bot.handleUpdate(update) });
      },
    },
    {
      method: 'POST',
      path: '/api/v1/vault/upload-links/redeem',
      audience: 'app',
      bodyLimitBytes: 1024,
      handler: async (c) => {
        const body = await readBody(c, RedeemRequest);
        const outcome = await deps.uploadLinks.redeem(principal(c).applicantId, body.token);
        if (outcome === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
        if (outcome === 'GONE') throw new ApiError('LINK_GONE');
        return c.json({ route: 'VAULT_UPLOAD' });
      },
    },
  ];
}
