import type { CoreConfig } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import type { IdGen } from '@prometheus/kernel';
import {
  KyselyOpsLockHolders,
  KyselyStepUpSubmissionStore,
  OpsLockWatchdog,
  StepUpVerifier,
  TicketIncidentSink,
} from '../modules/ops/index.js';

/** What the core does about the ops-api login (T8 P13b): it verifies every step-up before the database accepts one, and ends a session that keeps a lock. */
export interface SecurityWatch {
  readonly stepUps: StepUpVerifier;
  readonly opsLocks: OpsLockWatchdog;
}

/**
 * `db` is a pool of its own (`SECURITY_WATCH_CONNECTIONS`), never the core's: while L0 is frozen every connection of that pool may be a checkout waiting for it, and the watchdog would then wait behind
 * the freeze it exists to end.
 */
export const SECURITY_WATCH_CONNECTIONS = 2;

export function wireSecurityWatch(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly opsWebAuthn: CoreConfig['opsWebAuthn'];
  readonly now: () => Date;
  readonly log: (event: Record<string, unknown>) => void;
}): SecurityWatch {
  const incidents = new TicketIncidentSink(deps.db, deps.ids);
  return {
    stepUps: new StepUpVerifier({
      store: new KyselyStepUpSubmissionStore(deps.db),
      verifier: new SimpleWebAuthnVerifier(),
      incidents,
      rpId: deps.opsWebAuthn.rpId,
      origin: deps.opsWebAuthn.origin,
    }),
    opsLocks: new OpsLockWatchdog({
      sessions: new KyselyOpsLockHolders(deps.db),
      incidents,
      now: deps.now,
      log: deps.log,
    }),
  };
}
