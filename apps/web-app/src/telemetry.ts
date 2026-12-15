import type { MeView } from '@prometheus/contracts';
import { createTelemetry, type Telemetry } from '@prometheus/telemetry-core';
import { locale } from './locale';
import { session } from './session/app-session';

/**
 * The app.'s Tier-1 telemetry (docs/12, ENG-T7 1.1): RAM only, Global Privacy Control honoured by telemetry-core itself, and OFF until the
 * account's own switch is known: it starts opted out and `GET /me` (`analytics_opt_out: false`) of the CURRENT account is the only thing
 * that turns it on; the Settings switch (`PATCH /me/privacy`) flips it at once. A signed-out visitor is never counted here.
 *
 * R4a M-1: every change of account (sign-out, a refused refresh, another tab's sign-out, a sign-in, a different applicant) turns
 * collection off again and drops the queue, so an event recorded under one account is never sent with another account's bearer, and
 * the next account's own `/me` decides afresh.
 */
export const telemetry: Telemetry = createTelemetry({
  optedOut: true,
  locale: () => locale.value,
  headers: () => {
    const token = session.token.get();
    return token === null ? undefined : { authorization: `Bearer ${token}` };
  },
});

let collectingFor: string | null = null;

session.account.subscribe((account) => {
  const id = account?.applicantId ?? null;
  if (id === collectingFor) return;
  collectingFor = null;
  telemetry.setOptOut(true);
});

/** Applies the account's stored choice from `GET /me`, only when that answer belongs to the account signed in now. */
export function applyPrivacy(me: Pick<MeView, 'applicant_id' | 'analytics_opt_out'>): void {
  const current = session.account.value?.applicantId ?? null;
  if (current === null || me.applicant_id !== current) return;
  collectingFor = me.analytics_opt_out ? null : current;
  telemetry.setOptOut(me.analytics_opt_out);
}

/**
 * Funnel step 6 `checkout_started` (docs/12, contracts FUNNEL_STEPS, CLIENT authority), no props: the student pressed Pay with every
 * confirmation ticked and the card form valid, right before the order is created (the same moment as pay.'s parent checkout). Flushed at
 * once: the page may leave for a bank authentication next.
 */
export function trackCheckoutStarted(): boolean {
  const queued = telemetry.track('checkout_started');
  if (queued) telemetry.flush();
  return queued;
}

/** ENG-T7 M-B item 2: `intake_started`, a client attention event (no props beyond the mode; never transcript text). */
export function trackIntakeStarted(mode: 'voice' | 'chat'): boolean {
  return telemetry.track('intake_started', { mode });
}
