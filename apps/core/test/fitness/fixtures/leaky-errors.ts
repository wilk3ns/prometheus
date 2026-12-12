import { DurableStepFailed } from '../../../src/durable/errors.js';
import { BlueprintCompileError } from '../../../src/modules/apps/domain/blueprint.js';
import { registerBlueprintWorkflow } from '../../../src/modules/apps/infra/dbos-blueprint.js';

/** Pulls the module that registers `BlueprintCompileError` in the PII-free registry into this control's program. */
export const registers = registerBlueprintWorkflow;

declare const applicantEmail: string;
declare const which: 'A' | 'B';

/**
 * Failing control of M-4: a registered class built from a runtime string (here an applicant value, then a template literal) is found;
 * a literal and a union of literals are code-authored and pass; `DurableStepFailed` is the sanitiser's and may not be built here. Five registered constructions, three findings.
 */
export function constructions(): Error[] {
  return [
    new BlueprintCompileError('a constant message'),
    new BlueprintCompileError(which === 'A' ? 'message A' : 'message B'),
    new BlueprintCompileError(applicantEmail),
    new BlueprintCompileError(`failed for ${applicantEmail}`),
    new DurableStepFailed('step', null),
  ];
}
