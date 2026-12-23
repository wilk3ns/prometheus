import { describe, expect, it } from 'vitest';
import { ExperimentGuard } from '../src/modules/tel/index.js';
import {
  chiSquareEven,
  controlOf,
  evaluateExperiment,
  type HaltDecision,
  type VariantHealth,
} from '../src/modules/tel/domain/experiment-guard.js';

/** [ENG-T8 ADR-S-T8-13] the halt truth table: the split, the abandonment, the economics breakers, at and around every threshold. */
const v = (variant: string, subjects: number, matured = 0, abandoned = 0): VariantHealth => ({
  variant,
  subjects,
  matured,
  abandoned,
});
const reasonOf = (variants: readonly VariantHealth[], red: readonly string[] = []): string | undefined =>
  evaluateExperiment(variants, red)?.reason;

describe('[ADR-S-T8-13] sample ratio mismatch', () => {
  it.each([
    // [a, b, statistic, halted]: 1 degree of freedom, critical 10.828
    [100, 100, 0, false],
    [123, 77, 10.58, false],
    [124, 76, 11.52, true],
    [200, 0, 200, true],
  ])('%i against %i (chi-square %f): halted %s', (a, b, statistic, halted) => {
    expect(chiSquareEven([a, b])).toBeCloseTo(statistic, 6);
    expect(reasonOf([v('control', a), v('b', b)])).toBe(halted ? 'SRM' : undefined);
  });

  it('fewer than 200 subjects in total never halt, whatever the split', () => {
    expect(reasonOf([v('control', 199), v('b', 0)])).toBeUndefined();
    expect(reasonOf([v('control', 200), v('b', 0)])).toBe('SRM');
  });

  it('three and four variants use their own critical values (13.816, 16.266)', () => {
    const three = (x: number) => [v('control', 100 + x), v('b', 100 - x), v('c', 100)];
    expect(chiSquareEven([126, 74, 100])).toBeCloseTo(13.52, 6);
    expect(reasonOf(three(26))).toBeUndefined();
    expect(chiSquareEven([127, 73, 100])).toBeCloseTo(14.58, 6);
    expect(reasonOf(three(27))).toBe('SRM');
    const four = (x: number) => [v('control', 100 + x), v('b', 100 - x), v('c', 100), v('d', 100)];
    expect(reasonOf(four(28))).toBeUndefined(); // 15.68
    expect(reasonOf(four(29))).toBe('SRM'); // 16.82
  });
});

describe('[ADR-S-T8-13] abandonment above the control', () => {
  const pair = (n: number, control: number, m: number, variant: number) => [
    v('control', n, n, control),
    v('b', m, m, variant),
  ];
  it.each([
    [50, 10, 50, 11, 'ABANDONMENT'], // exactly +2.0 points at the smallest n
    [100, 20, 100, 21, undefined], // +1.0
    [1000, 200, 1000, 219, undefined], // +1.9
    [1000, 200, 1000, 220, 'ABANDONMENT'], // exactly +2.0
    [49, 0, 50, 50, undefined], // the control is too small to compare with
    [50, 0, 49, 49, undefined], // the variant is too small
    [50, 25, 50, 0, undefined], // a better variant is no reason to halt
  ] as const)('control %i/%i against %i/%i: %s', (n, c, m, a, expected) => {
    expect(reasonOf(pair(n, c, m, a))).toBe(expected);
  });

  it('only matured subjects are judged: a crowd assigned a minute ago is not abandoned', () => {
    expect(reasonOf([v('control', 90, 49, 0), v('b', 90, 49, 49)])).toBeUndefined();
  });

  it('the control is the variant called control wherever it stands, else the first', () => {
    expect(controlOf([v('b', 1), v('control', 1)])?.variant).toBe('control');
    expect(controlOf([v('a', 1), v('b', 1)])?.variant).toBe('a');
    expect(reasonOf([v('b', 50, 50, 11), v('control', 50, 50, 10)])).toBe('ABANDONMENT');
    expect(reasonOf([v('a', 50, 50, 11), v('b', 50, 50, 10)])).toBeUndefined();
  });
});

describe('[ADR-S-T8-13] a RED breaker', () => {
  const quiet = [v('control', 1), v('b', 1)];
  it.each([
    ['CB-01', 'BREAKER'],
    ['CB-02', 'BREAKER'],
    ['CB-03', undefined],
    ['CB-04', undefined],
    ['CB-05', undefined],
    ['CB-06', 'BREAKER'],
  ])('%s RED: %s', (id, expected) => {
    expect(reasonOf(quiet, [id])).toBe(expected);
  });
  it('nothing wrong is no halt; the rules are asked in order', () => {
    expect(evaluateExperiment(quiet, [])).toBeUndefined();
    expect(reasonOf([v('control', 200, 200, 0), v('b', 0)], ['CB-01'])).toBe('SRM');
    expect(evaluateExperiment(quiet, ['CB-06', 'CB-03', 'CB-01'])?.stats).toEqual({
      breakers: ['CB-01', 'CB-06'],
    });
  });
});

describe('[ADR-S-T8-13] one pass over the running experiments', () => {
  const pass = async (over: { readonly unhealthy?: readonly string[]; readonly broken?: string } = {}) => {
    const halts: Array<readonly [string, HaltDecision['reason']]> = [];
    const logs: Array<Record<string, unknown>> = [];
    const guard = new ExperimentGuard(
      {
        runningKeys: () => Promise.resolve(['exp_a', 'exp_b', 'exp_c']),
        health: (key) =>
          key === over.broken
            ? Promise.reject(new Error('db down'))
            : Promise.resolve([v('control', 200), v('b', over.unhealthy?.includes(key) === true ? 0 : 200)]),
        // exp_c was stopped by ops between the read and the halt
        halt: (key, d) => (halts.push([key, d.reason]), Promise.resolve(key !== 'exp_c')),
      },
      (e) => logs.push(e),
    );
    return { report: await guard.run([]), halts, logs };
  };

  it('halts the unhealthy one only, and counts only the halts that took', async () => {
    const p = await pass({ unhealthy: ['exp_b', 'exp_c'] });
    expect(p.halts).toEqual([
      ['exp_b', 'SRM'],
      ['exp_c', 'SRM'],
    ]);
    expect(p.report).toEqual({ halted: 1, failed: 0 });
  });

  it('a failing experiment is logged P1 and counted, and never hides the next one', async () => {
    const p = await pass({ unhealthy: ['exp_b'], broken: 'exp_a' });
    expect(p.report).toEqual({ halted: 1, failed: 1 });
    expect(p.logs).toMatchObject([
      { event: 'EXPERIMENT_GUARD_FAILED', severity: 'P1', experimentKey: 'exp_a' },
    ]);
  });
});
