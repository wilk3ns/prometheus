import type { TimerHandler, TimerKind } from '../../apps/index.js';
import type { IntakeStore } from './ports.js';

/**
 * WF-21 handler of the voice slot expiry (F-25). It replaces the in-memory expiry of the 60 s sweep with a durable timer armed in the slot
 * claim's own transaction; the handler is the existing idempotent slot-expiry CAS, so a re-dispatch after a crash is harmless. Everything
 * AFTER the expiry (grace window, vendor reconciliation, WF-11 in EXPIRED mode) stays with the reconciler, which is also the backstop for
 * slots claimed before migration 0017 (they carry no timer).
 */
export function intakeTimerHandlers(
  store: Pick<IntakeStore, 'expireSlot'>,
  log: (event: Record<string, unknown>) => void,
): Partial<Record<TimerKind, TimerHandler>> {
  return {
    VOICE_SESSION_TIMEOUT: async (t) => {
      const expired = await store.expireSlot(t.targetId);
      if (expired) log({ event: 'VOICE_SLOT_EXPIRED_BY_TIMER', severity: 'INFO', slotId: t.targetId });
    },
  };
}
