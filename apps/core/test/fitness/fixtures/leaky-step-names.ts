import { durableStep, durableWorkflow } from '../../../src/durable/dbos.js';

declare const applicantEmail: string;
declare const round: number;
declare const kind: 'a' | 'b';

/**
 * Failing control of L-5 (architect A-1 follow-up) and of the options form of `durableWorkflow`. The step / workflow name is recorded in
 * dbos_core, so it is code-authored text: a plain `string` (here an e-mail address) is a finding; literals, literal unions and
 * templates of literals and numbers are not. The workflow with an options object leaks through its ARGUMENT (found only when the
 * scanner looks at the function argument, not at position 1). Exactly three findings.
 */
export async function names(): Promise<void> {
  await durableStep('literal', () => Promise.resolve('ok' as const));
  await durableStep(`round-${round}`, () => Promise.resolve('ok' as const));
  await durableStep(`kind-${kind}`, () => Promise.resolve('ok' as const));
  await durableStep(applicantEmail, () => Promise.resolve('ok' as const));
  await durableStep(`send-${applicantEmail}`, () => Promise.resolve('ok' as const));
}

export const leakyOptionsWorkflow = durableWorkflow('options-form', { piiFree: [] }, (email: string) =>
  Promise.resolve(email === '' ? ('Y' as const) : ('Z' as const)),
);
