import type { ProdCuratorConfig } from '@prometheus/config';
import {
  assertEgressIsolated,
  canaryProbes,
  watchIsolation,
  type IsolationProbes,
  type WatchOptions,
} from '../ops/egress-isolation.js';

/**
 * The curator reads pages from the internet and may reach nothing else, so a process of it opens NOTHING before its egress isolation was proved for the profile it runs under (ADR-S-T8-06, R2 M-3). The
 * composition asks for the proof as a value only this function makes: an entry that forgets it does not compile.
 */
declare const proven: unique symbol;
export interface ProvenEgress {
  readonly [proven]: true;
}

export type EgressWatch = Pick<WatchOptions, 'signal' | 'onBreach'>;
/** What the proof needs to know of the deployment. */
export type EgressDeployment =
  | { readonly profile: 'self-hosted' }
  | Pick<Extract<ProdCuratorConfig, { profile: 'azure' }>, 'profile' | 'egressDenyCanaries'>;

/** The canaries belong to other services of the VNet: once a minute is often enough to notice, and seldom enough not to be load. */
export const CANARY_INTERVAL_MS = 60_000;

/** The rules of the sidecar's network namespace, or the canaries the subnet's rules must drop; proved now and again while the process runs. `probes` replaces the azure sockets in a test. */
export async function proveEgressIsolation(
  deployment: EgressDeployment,
  watch: EgressWatch,
  probes?: IsolationProbes,
): Promise<ProvenEgress> {
  switch (deployment.profile) {
    case 'self-hosted':
      await assertEgressIsolated();
      void watchIsolation(watch);
      break;
    case 'azure': {
      const canaries = probes ?? canaryProbes(deployment.egressDenyCanaries);
      await assertEgressIsolated(canaries);
      void watchIsolation({ ...watch, probes: canaries, intervalMs: CANARY_INTERVAL_MS });
      break;
    }
  }
  return {} as ProvenEgress;
}
