import { SwapDeltaQuoteRequest, SwapPaymentRequiredResponse, SwapQuoteInputs } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';

/** [T5-G3][TECH_CONSULT-10 Q1] `swap_quote_inputs` carries `admission_season` and is exactly the `/cart/quote` SWAP_DELTA body. */
const inputs = {
  kind: 'SWAP_DELTA' as const,
  application_id: '00000000-0000-7000-8000-000000000001',
  program_ids: ['p-1'],
  admission_season: '2027-FALL',
};

describe('[T5-G3][Q1] swap quote contract', () => {
  it('the PAYMENT_REQUIRED answer parses, and its swap_quote_inputs is accepted verbatim as the quote request', () => {
    const answer = SwapPaymentRequiredResponse.parse({
      result: 'PAYMENT_REQUIRED',
      swap_quote_inputs: inputs,
      delta_eur_cents: 5600,
    });
    expect(SwapDeltaQuoteRequest.parse(answer.swap_quote_inputs)).toEqual(inputs);
    expect(SwapQuoteInputs).toBe(SwapDeltaQuoteRequest);
  });
  it('control: without admission_season (or with an extra key, or two programmes) the schema refuses', () => {
    const without = Object.fromEntries(Object.entries(inputs).filter(([k]) => k !== 'admission_season'));
    expect(SwapQuoteInputs.safeParse(without).success).toBe(false);
    expect(SwapQuoteInputs.safeParse({ ...inputs, promo_code: 'X' }).success).toBe(false);
    expect(SwapQuoteInputs.safeParse({ ...inputs, program_ids: ['p-1', 'p-2'] }).success).toBe(false);
    expect(
      SwapPaymentRequiredResponse.safeParse({ result: 'PAYMENT_REQUIRED', swap_quote_inputs: inputs })
        .success,
    ).toBe(false);
  });
});
