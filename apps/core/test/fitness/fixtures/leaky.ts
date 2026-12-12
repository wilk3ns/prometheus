import { durableWorkflow } from '../../../src/durable/dbos.js';
import type { DurableIo } from '../../../src/durable/durable-types.js';
import type { MatchedProfileSnapshot } from '../../../src/modules/apps/domain/profile-snapshot.js';

/** The SDK is not imported (vendor confinement): the fitness test recognises the call by its `DBOS.startWorkflow` shape. */
declare const DBOS: {
  startWorkflow<A extends unknown[], R>(
    wf: (...args: A) => Promise<R>,
    options: { workflowID: string },
  ): (...args: A) => Promise<unknown>;
};

/**
 * The failing control of `dbos-durable-shapes.test.ts`: three deliberate leaks, one per kind. This file lives outside `src/`
 * and outside the tsconfig on purpose (it does not type-check: that is the point); the fitness test compiles it on its own and
 * must report exactly three findings.
 */
export async function leakyStep(io: DurableIo): Promise<void> {
  // 1: a step output carrying an e-mail address
  await io.step('leaky-step', () => Promise.resolve({ email: 'applicant@example.test' as string }));
}

// 2: a workflow argument carrying the matched profile snapshot
export const leakyWorkflow = durableWorkflow('leaky', (snapshot: MatchedProfileSnapshot) =>
  Promise.resolve(snapshot.is_minor ? ('MINOR' as const) : ('ADULT' as const)),
);

const cleanWorkflow = durableWorkflow('clean', (marker: 'x') =>
  Promise.resolve(marker === 'x' ? ('Y' as const) : ('Z' as const)),
);

// 3: a workflow id built from a template literal instead of a validated key
export async function leakyStart(n: number): Promise<void> {
  await DBOS.startWorkflow(cleanWorkflow, { workflowID: `wf:${n}:${Math.random()}` })('x');
}
