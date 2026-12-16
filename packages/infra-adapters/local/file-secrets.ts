import { FileSecretsAdapter as HardenedFileSecretsAdapter } from '../file-secrets/index.js';

/**
 * Legacy shape for one tranche (ADR-S-T8-02 "thin re-exports"): `new FileSecretsAdapter(dir)` of the dev stack, which is the hardened adapter in dev-test mode
 * (path containment and the name charset apply; the mode and placeholder checks do not). T8 P19 removes it.
 */
export class FileSecretsAdapter extends HardenedFileSecretsAdapter {
  constructor(dir: string) {
    super({ dir, mode: 'dev-test' });
  }
}
