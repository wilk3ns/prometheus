import { ApiProblemError } from '@prometheus/api-client';
import { signal } from '@preact/signals';
import { takeCaptured } from '../boot/scrub';
import { onForget, sessionEpoch, stillCurrent } from '../forget';
import { redeemUploadLink } from './api';

/**
 * The Telegram upload deep link (`{app}/vault/upload#t=<token>`, TC-19 F-18): boot/scrub.ts removed the fragment from the address bar
 * before any other module ran and holds the token in its closure. Here it is handed over ONCE, redeemed through
 * `POST /vault/upload-links/redeem` (the link must be the signed-in student's own; it only routes, it never authenticates), and dropped:
 * after this call no reference to it remains. The outcome is an in-memory notice the Applications view shows (nothing is stored).
 */
export type RedeemNotice = 'working' | 'done' | 'gone' | 'unknown' | 'failed';
export const redeemNotice = signal<RedeemNotice | null>(null);
// N-AA: the next account in this tab never sees the previous person's link notice
onForget(() => {
  redeemNotice.value = null;
});

export function outcomeOf(error: unknown): RedeemNotice {
  if (error instanceof ApiProblemError && error.code === 'LINK_GONE') return 'gone';
  if (error instanceof ApiProblemError && error.code === 'NOT_FOUND') return 'unknown';
  return 'failed';
}

/** Redeems a held token (if any) and resolves when the server answered; `false` when there was nothing to redeem. */
export function startRedeem(
  redeem: (token: string) => Promise<unknown> = redeemUploadLink,
): Promise<boolean> {
  const token = takeCaptured('vaultToken');
  if (token === null) return Promise.resolve(false);
  redeemNotice.value = 'working';
  // M-B5 N-AI: the outcome belongs to the session that redeemed (a sign-out meanwhile drops it)
  const epoch = sessionEpoch();
  return redeem(token).then(
    () => {
      if (stillCurrent(epoch)) redeemNotice.value = 'done';
      return true;
    },
    (error: unknown) => {
      if (stillCurrent(epoch)) redeemNotice.value = outcomeOf(error);
      return true;
    },
  );
}
