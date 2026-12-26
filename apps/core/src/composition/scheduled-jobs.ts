import type { CoreConfig } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import type { IdGen } from '@prometheus/kernel';
import { KyselyCuratorBacklog } from '../modules/apps/index.js';
import { ErasuresExporter, KyselyErasuresSource } from '../modules/compliance/index.js';
import {
  CB05,
  KyselyAiSpendInputs,
  KyselyBreakerInputs,
  KyselyBreakerState,
  KyselyCb04Quarantine,
  KyselyPaidFlagReaudit,
  Wf15,
  type RegistrationMarket,
} from '../modules/econ/index.js';
import {
  AssertionAuditor,
  CuratorDownWatch,
  CuratorRejectionWatch,
  KyselyAssertionAuditStore,
  KyselyRejectedRequestSource,
  SignatureWatch,
  TicketIncidentSink,
  type IncidentSinkPort,
  type JobClaimPort,
} from '../modules/ops/index.js';
import { ExperimentGuard, KyselyExperimentHealth } from '../modules/tel/index.js';
import type { CoreAdapters } from './adapters.js';

export interface ScheduledJobs {
  /** WF-15: CB-01 .. CB-06 every five minutes (cluster-wide claim). */
  readonly breakers: Wf15;
  /** R-STEPUP-1: re-verifies every stored admin assertion outside the ops-api. */
  readonly assertionAudit: AssertionAuditor;
  /** The curator outcomes that mean a compromised ops-api, a request it could not apply, a stuck urgent quarantine: each one page. */
  readonly curatorRejections: CuratorRejectionWatch;
  /** The age of the oldest work left for the wiki-curator, verification requests and back-office inbox (`CURATOR_DOWN`, ADR-S-T8-16 Decision 3). */
  readonly curatorDown: CuratorDownWatch;
  /** T8 P6-4: the age of the malware signatures (P2 after 3 days, P1 after 7); does nothing without a scanner. */
  readonly signatures: SignatureWatch;
  /** T8 P17.3: the daily export of the erasure ledger (P1 after 36 hours without one); does nothing without a store. */
  readonly erasuresExport: ErasuresExporter;
}

/**
 * The scheduled jobs of T6 M-C3 part 2, run by the core's 60 s sweep as `app_core` (the sweep is this codebase's scheduler: DBOS owns durable workflows, a periodic
 * pass is an isolated sweep job claimed cluster-wide in `ops.core_job_claim`, like `tel` upkeep). Nothing here is reachable from a request.
 */
export function wireScheduledJobs(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly config: Pick<CoreConfig, 'commerce' | 'opsWebAuthn'>;
  readonly adapters: Pick<CoreAdapters, 'scanner' | 'erasuresExport'>;
  readonly claims: JobClaimPort;
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
}): ScheduledJobs {
  const registered = new Set<RegistrationMarket>(
    CB05.registrationMarkets.filter((m) => deps.config.commerce.vatTin[m] !== undefined),
  );
  return {
    signatures: new SignatureWatch({
      scanner: deps.adapters.scanner,
      incidents: deps.incidents,
      claims: deps.claims,
      now: () => new Date(),
    }),
    erasuresExport: new ErasuresExporter({
      access: deps.adapters.erasuresExport,
      source: new KyselyErasuresSource(deps.db),
      claims: deps.claims,
      incidents: deps.incidents,
      now: () => new Date(),
    }),
    breakers: new Wf15({
      inputs: new KyselyBreakerInputs(deps.db, registered),
      breakers: new KyselyBreakerState(deps.db),
      quarantine: new KyselyCb04Quarantine(deps.db, deps.ids, deps.incidents),
      reaudit: new KyselyPaidFlagReaudit(deps.db, deps.ids, deps.incidents),
      incidents: deps.incidents,
      onceIncidents: new TicketIncidentSink(deps.db, deps.ids),
      aiSpend: new KyselyAiSpendInputs(deps.db),
      experiments: new ExperimentGuard(new KyselyExperimentHealth(deps.db, deps.incidents), deps.log),
      claims: deps.claims,
      uahPerEur: deps.config.commerce.uahPerEur ?? null,
      now: () => new Date(),
      log: deps.log,
    }),
    assertionAudit: new AssertionAuditor({
      store: new KyselyAssertionAuditStore(deps.db),
      verifier: new SimpleWebAuthnVerifier(),
      incidents: deps.incidents,
      rpId: deps.config.opsWebAuthn.rpId,
      origin: deps.config.opsWebAuthn.origin,
    }),
    curatorRejections: new CuratorRejectionWatch(
      new KyselyRejectedRequestSource(deps.db),
      deps.incidents,
      deps.log,
    ),
    curatorDown: new CuratorDownWatch({
      source: new KyselyCuratorBacklog(deps.db),
      incidents: deps.incidents,
      claims: deps.claims,
    }),
  };
}
