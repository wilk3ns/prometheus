import { pgErrorCode } from '@prometheus/db';
import { StepUpRefusedError } from './action-runner.js';

/** What the step-up proof of a SECURITY DEFINER wrapper or trigger raises (SQLSTATE 42501) when the challenge was not consumed in this transaction or the role lost the capability. */
const STEP_UP_REFUSAL =
  /STEP_UP_NOT_CONSUMED_IN_TX|CAPABILITY_NOT_GRANTED|PAYLOAD_UNBOUND|OVERRIDE_PAYLOAD_MISMATCH|PRICE_SET_STEP_UP_MISSING|PRICE_ADMIN_ROLE|CAMPAIGN_STEP_UP_MISSING|CAMPAIGN_ROLE/;

/**
 * A refusal INSIDE the database after the verifier accepted the assertion: the same 403 as every refused step-up (the runner records the security event and the
 * caller learns nothing more). Anything else is not this function's to translate: `undefined`, the caller rethrows it.
 */
export function stepUpRefusalOf(error: unknown): StepUpRefusedError | undefined {
  const message = error instanceof Error ? error.message : '';
  return pgErrorCode(error) === '42501' && STEP_UP_REFUSAL.test(message)
    ? new StepUpRefusedError('CAPABILITY_NOT_GRANTED')
    : undefined;
}

/** `work()`, with a database step-up refusal turned into the runner's refusal. */
export async function withStepUpRefusal<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw stepUpRefusalOf(error) ?? error;
  }
}
