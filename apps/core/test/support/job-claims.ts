import type { JobClaimPort } from '../../src/modules/ops/index.js';

/** Claims that are always free: the job is driven by hand. */
export const freeClaims: JobClaimPort = {
  claim: () => Promise.resolve(true),
  release: () => Promise.resolve(),
};

/** Each job is claimed once and for good, until it is released. */
export class OnceClaims implements JobClaimPort {
  private readonly held = new Set<string>();

  claim(job: string): Promise<boolean> {
    return Promise.resolve(!this.held.has(job) && (this.held.add(job), true));
  }
  release(job: string): Promise<void> {
    this.held.delete(job);
    return Promise.resolve();
  }
}
