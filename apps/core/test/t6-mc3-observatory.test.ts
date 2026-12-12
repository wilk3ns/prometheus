import { describe, expect, it } from 'vitest';
import type { TxScope } from '@prometheus/db';
import { FUNNEL_WATERFALL_STEPS } from '../src/modules/tel/index.js';
import {
  KILLERS_TOP_N,
  buildWaterfall,
  topKillers,
  type ExposedFunnelCell,
} from '../src/modules/admin/domain/observatory.js';
import { ObservatoryService, type AdminReadTx } from '../src/modules/admin/index.js';
import type { ObservatoryReadPort } from '../src/modules/admin/app/intelligence-ports.js';

/**
 * [T6-M-C3][M8][architect PR_ARCH_REVIEW F2][guardrails: k >= 5 (a suppressed cell feeds no figure), docs/08 Module 8 Zone 2 / Zone 3 (nine steps, top six killers, no money)] the pure
 * waterfall and conversion-killer derivations, over an INJECTED step tuple (docs/12 names no event for any of the nine steps, so the shipped tuple is unmapped and says so).
 */
const STEPS = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9'].map((eventName, i) => ({
  ordinal: i + 1,
  eventName,
}));
const cell = (day: string, stepKey: string, actors: number | null): ExposedFunnelCell => ({
  day,
  stepKey,
  suppressed: actors === null,
  distinctActors: actors,
});

describe('[T6-M-C3][M8] the shipped step tuple', () => {
  it('has nine ordered steps and invents no event name (docs/12 gap): all unmapped, so nothing is derived', () => {
    expect(FUNNEL_WATERFALL_STEPS.map((s) => s.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(FUNNEL_WATERFALL_STEPS.every((s) => s.eventName === null)).toBe(true);
    const cells = [cell('2026-12-01', 'landing_view', 50)];
    expect(buildWaterfall(cells, FUNNEL_WATERFALL_STEPS)).toEqual({
      cells: [],
      unmappedOrdinals: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    });
    expect(topKillers(cells, FUNNEL_WATERFALL_STEPS)).toEqual({ killers: [], partial: false });
  });
});

describe('[T6-M-C3][M8] buildWaterfall', () => {
  it('one cell per day and step in step order (newest day first), retention from the previous step as a one-decimal percent', () => {
    const w = buildWaterfall(
      [cell('2026-12-01', 'e1', 200), cell('2026-12-01', 'e2', 150), cell('2026-12-02', 'e1', 10)],
      STEPS.slice(0, 3),
    );
    expect(w.unmappedOrdinals).toEqual([]);
    expect(w.cells.map((c) => `${c.day}#${c.ordinal}`)).toEqual([
      '2026-12-02#1',
      '2026-12-02#2',
      '2026-12-02#3',
      '2026-12-01#1',
      '2026-12-01#2',
      '2026-12-01#3',
    ]);
    const d1 = w.cells.filter((c) => c.day === '2026-12-01');
    expect(d1.map((c) => c.retentionFromPrevPct)).toEqual([null, 75, 0]);
    expect(d1[2]).toMatchObject({ distinctActors: 0, suppressed: false });
  });

  it('FAILING CONTROL: retention exists only when BOTH cells are exposed: a suppressed cell has no measure and no neighbour derives one from it', () => {
    const w = buildWaterfall(
      [cell('d', 'e1', 100), cell('d', 'e2', null), cell('d', 'e3', 40)],
      STEPS.slice(0, 3),
    );
    expect(w.cells.map((c) => [c.suppressed, c.distinctActors, c.retentionFromPrevPct])).toEqual([
      [false, 100, null],
      [true, null, null],
      [false, 40, null],
    ]);
  });
});

describe('[T6-M-C3][M8] topKillers', () => {
  it('ranks transitions by actors lost, at most six, ties by earlier step; a transition that lost nobody is no killer', () => {
    const actors = [1000, 900, 700, 650, 300, 250, 100, 100, 40];
    const cells = actors.map((a, i) => cell('d', `e${i + 1}`, a));
    const out = topKillers(cells, STEPS);
    expect(out.partial).toBe(false);
    expect(out.killers).toHaveLength(KILLERS_TOP_N);
    expect(out.killers.map((k) => [k.fromOrdinal, k.droppedActors])).toEqual([
      [4, 350],
      [2, 200],
      [6, 150],
      [1, 100],
      [8, 60],
      [3, 50],
    ]);
    expect(out.killers.some((k) => k.fromOrdinal === 7)).toBe(false);
    expect(out.killers[0]).toMatchObject({ fromActors: 650, toActors: 300, dropPct: 53.8 });
  });

  it('FAILING CONTROL: a suppressed cell feeds nothing and the result says partial; with the suppressed day alone there is nothing to rank', () => {
    const exposed = [cell('d1', 'e1', 100), cell('d1', 'e2', 40)];
    expect(topKillers(exposed, STEPS.slice(0, 2))).toMatchObject({ partial: false });
    const withHidden = [...exposed, cell('d2', 'e1', 9000), cell('d2', 'e2', null)];
    const out = topKillers(withHidden, STEPS.slice(0, 2));
    expect(out.partial).toBe(true);
    expect(out.killers).toEqual([
      { fromOrdinal: 1, toOrdinal: 2, fromActors: 100, toActors: 40, droppedActors: 60, dropPct: 60 },
    ]);
    expect(topKillers([cell('d2', 'e1', null), cell('d2', 'e2', 5)], STEPS.slice(0, 2))).toEqual({
      killers: [],
      partial: true,
    });
  });

  it('a step without a mapped event ends the chain: the transitions around it are not ranked', () => {
    const steps = [STEPS[0]!, { ordinal: 2, eventName: null }, STEPS[2]!];
    expect(topKillers([cell('d', 'e1', 50), cell('d', 'e3', 5)], steps)).toEqual({
      killers: [],
      partial: false,
    });
  });
});

describe('[T6-M-C3][M8] ObservatoryService serves both views from the funnel read alone', () => {
  const tx = { scope: {} as TxScope } as unknown as AdminReadTx;
  it('waterfall and killers call funnel() only; the reader has no cohort or hook-to-revenue method (Zone 4 is Phase 1.5)', async () => {
    const seen: string[] = [];
    const reader: ObservatoryReadPort = {
      funnel: () => (
        seen.push('funnel'),
        Promise.resolve([
          { day: 'd', stepKey: 'e1', suppressed: false, distinctActors: 80, events: 80 },
          { day: 'd', stepKey: 'e2', suppressed: false, distinctActors: 20, events: 20 },
        ])
      ),
      dualBuyer: () => (seen.push('dual'), Promise.resolve([])),
    };
    expect(Object.keys(reader).sort()).toEqual(['dualBuyer', 'funnel']);
    const service = new ObservatoryService(reader, reader, STEPS.slice(0, 2));
    const w = await service.read(tx, 'waterfall', 'K5', {});
    expect(w.result).toMatchObject({
      unmapped_steps: [],
      cells: [
        { step: 1, distinct_actors: 80, retention_from_prev_pct: null },
        { step: 2, distinct_actors: 20, retention_from_prev_pct: 25 },
      ],
    });
    const k = await service.read(tx, 'killers', 'K5', {});
    expect(k.result).toMatchObject({
      partial: false,
      killers: [{ from_step: 1, to_step: 2, dropped_actors: 60, drop_pct: 75 }],
    });
    expect(seen).toEqual(['funnel', 'funnel']);
    expect(JSON.stringify(k.result)).not.toMatch(/eur|utm|cohort/u);
  });
});
