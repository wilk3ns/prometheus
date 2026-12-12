import { describe, expect, it } from 'vitest';
import { NO_VENDOR_FACTS, fetchVendorFacts } from '../src/modules/commerce/settlement/resolution.js';

/**
 * [T6-M-C3][architect PR review C2 note 3][ENG-T4 section 4.4 R-7] an obligation with no PaymentIntent (the obligation is unknown, or has none) never reaches the vendor: the port is not called, the
 * answer is the empty facts. The failing control is a known PaymentIntent, which reads both lists.
 */
describe('[T6-M-C3][note 3] fetchVendorFacts', () => {
  const counting = () => {
    const calls: string[] = [];
    return {
      calls,
      port: {
        listDisputes: (pi: string) => {
          calls.push(`disputes:${pi}`);
          return Promise.resolve([]);
        },
        listRefunds: (pi: string) => {
          calls.push(`refunds:${pi}`);
          return Promise.resolve([]);
        },
      },
    };
  };

  it('a null PaymentIntent makes ZERO port calls and answers the empty facts', async () => {
    const { calls, port } = counting();
    expect(await fetchVendorFacts(port, null)).toBe(NO_VENDOR_FACTS);
    expect(calls).toEqual([]);
  });

  it('FAILING CONTROL: a known PaymentIntent reads the disputes and the refunds of THAT intent', async () => {
    const { calls, port } = counting();
    await fetchVendorFacts(port, 'pi_known');
    expect(calls.sort()).toEqual(['disputes:pi_known', 'refunds:pi_known']);
  });
});
