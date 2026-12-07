import type { DurableIo } from '../../../src/durable/durable-types.js';

/**
 * Failing control of M-3: every output below is a perfectly Durable SHAPE (numbers, literals), but the property NAMES are the
 * applicant's: a canary key (`gpa_normalized_100`), a snapshot field (`target_degree`) and an `expiry` that is not the verdict's enum.
 * Lives outside `src/` and the tsconfig on purpose; the fitness test must report exactly these three.
 */
export async function leakyNames(io: DurableIo): Promise<void> {
  await io.step('grade', () => Promise.resolve({ gpa_normalized_100: 87 }));
  await io.step('degree', () => Promise.resolve({ target_degree: 1 }));
  await io.step('expiry', () => Promise.resolve({ expiry: 1934150400000 }));
  // the verdict's own enum is allowed
  await io.step('verdict', () => Promise.resolve({ expiry: 'PARKED' as 'PARKED' | 'NONE' }));
}
