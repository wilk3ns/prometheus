import { ConfigError, type ProdCuratorConfig } from '@prometheus/config';
import { assertEgressIsolated, watchIsolation, type WatchOptions } from '../ops/egress-isolation.js';

/**
 * The curator reads pages from the internet and may reach nothing else, so a process of it opens NOTHING before its egress isolation was proved for the profile it runs under (ADR-S-T8-06, R2 M-3). The
 * composition asks for the proof as a value only this function makes: an entry that forgets it does not compile, and a profile without a proof of its own does not start.
 */
declare const proven: unique symbol;
export interface ProvenEgress {
  readonly [proven]: true;
}

export type EgressWatch = Pick<WatchOptions, 'signal' | 'onBreach'>;

export async function proveEgressIsolation(
  profile: ProdCuratorConfig['profile'],
  watch: EgressWatch,
): Promise<ProvenEgress> {
  switch (profile) {
    case 'self-hosted':
      // the rules of the sidecar's network namespace, proved now and again while the process runs
      await assertEgressIsolated();
      void watchIsolation(watch);
      return {} as ProvenEgress;
    case 'azure':
      // P16 brings Azure's own egress control and its proof with it
      throw new ConfigError(
        [
          `EGRESS_PROOF_NOT_IMPLEMENTED: INFRA_PROFILE=${profile} has no proof of egress isolation yet, so the crawler does not start`,
        ],
        ['EGRESS_PROOF_NOT_IMPLEMENTED'],
      );
  }
}
