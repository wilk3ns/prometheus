import { sha256Hex } from '@prometheus/kernel';
import type { TelegramStore, UploadLinkRedemption } from './telegram-ports.js';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Redemption of the vault upload deep link the Telegram media reply carries (TC-19 F-18). The token only ROUTES: the redeemer is already
 * signed in and the link must be THEIR OWN (`applicant_id = jwt.sub`); it never authenticates anyone. A malformed, unknown or foreign token
 * is `NOT_FOUND` (uniform, so a token cannot be probed); the caller's own spent or expired token is `GONE`.
 */
export class UploadLinks {
  constructor(private readonly store: TelegramStore) {}

  redeem(applicantId: string, token: string): Promise<UploadLinkRedemption> {
    if (!TOKEN.test(token)) return Promise.resolve('NOT_FOUND');
    return this.store.redeemUploadLink(applicantId, sha256Hex(token));
  }
}
