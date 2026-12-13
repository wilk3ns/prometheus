import { createTelemetry, type Telemetry } from '@prometheus/telemetry-core';
import { locale } from './locale';
import { session } from './session/app-session';

/**
 * The app.'s Tier-1 telemetry (docs/12, ENG-T7 1.1): RAM only, Global Privacy Control honoured by telemetry-core itself, and OFF until the
 * account's own switch is known: it starts opted out and `GET /me` (`analytics_opt_out: false`) is the only thing that turns it on; the
 * Settings switch (`PATCH /me/privacy`) flips it at once. A signed-out visitor is never counted here. Batches carry the in-memory bearer.
 */
export const telemetry: Telemetry = createTelemetry({
  optedOut: true,
  locale: () => locale.value,
  headers: () => {
    const token = session.token.get();
    return token === null ? undefined : { authorization: `Bearer ${token}` };
  },
});

/** ENG-T7 M-B item 2: `intake_started`, a client attention event. The hook point is here; the intake (M-B2) calls it when a session starts. */
export function trackIntakeStarted(mode: 'voice' | 'chat'): boolean {
  return telemetry.track('intake_started', { mode });
}
