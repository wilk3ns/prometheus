import { describe, expect, it } from 'vitest';
import { priceChangeOf, toProblem, ApiProblemError } from '../src/problem.js';
import fixture from '../../contracts/test/fixtures/n-1/problem-price-changed.json' with { type: 'json' };

/** [ADR-S-T8-14 versioning] the client's problem reader against the N-1 server's problem body, and against a newer server's additions. */
const body: Record<string, unknown> = fixture;

describe('toProblem over the N-1 problem body', () => {
  it('reads the 409 PRICE_CHANGED with its new totals', () => {
    const problem = toProblem(409, body);
    expect(problem.code).toBe('PRICE_CHANGED');
    expect(priceChangeOf(new ApiProblemError(problem))?.newPricedSha256).toMatch(/^0+2$/);
  });

  it('keeps a code this client does not know and ignores unknown keys (a newer server)', () => {
    const problem = toProblem(409, { ...body, code: 'A_CODE_FROM_THE_NEXT_RELEASE', surprise: { deep: 1 } });
    expect(problem.code).toBe('A_CODE_FROM_THE_NEXT_RELEASE');
    expect(problem).not.toHaveProperty('surprise');
  });

  it('FAILING CONTROL: a body that is not a problem document falls back by status, never to the body', () => {
    expect(toProblem(503, { code: 'lowercase', status: 503 }).code).toBe('SERVICE_UNAVAILABLE');
  });
});
