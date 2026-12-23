import { describe, expect, it } from 'vitest';
import {
  BREAKER_IDS,
  CB04_PAID_FLAG,
  Wf15,
  evaluateCb01,
  evaluateCb02,
  evaluateCb03,
  evaluateCb04,
  evaluateCb05,
  evaluateCb06,
  isEscalation,
  paidFlagReaudits,
  specState,
  ticketPriority,
  type BreakerEvaluation,
  type BreakerId,
  type BreakerState,
  type Cb01Input,
  type Cb02Input,
  type Cb05Input,
  type Cb06Input,
  type PaidFlagSignal,
  type SpecSignal,
} from '../src/modules/econ/index.js';
import type {
  AiSpendInputsPort,
  BreakerInputsPort,
  BreakerStatePort,
  Cb04QuarantinePort,
  PaidFlagReauditPort,
} from '../src/modules/econ/index.js';
import type { Incident, IncidentSinkPort } from '../src/modules/ops/index.js';
import {
  QUIET_AI_SPEND,
  QUIET_EXPERIMENTS,
  QUIET_ONCE,
  aiSpendInputs,
  onceIncidents,
} from './support/ai-spend-fakes.js';

/**
 * [T6-M-C3][P2 item 1][ENG-T6 section 6 M2/M6: CB-01..CB-06 thresholds, minimum samples, Yellow / Red, actions] the breaker table, one row per edge: the sample one below its
 * minimum and AT it, each threshold exactly ON the line and one step over it.
 */
const cb01 = (o: Partial<Cb01Input> = {}): Cb01Input => ({
  voiceCostUsd7d: 0,
  paidCarts7d: 0,
  voiceCostUsd24h: 0,
  intakeCompleted7d: 0,
  intakePaid7d: 0,
  seedThresholds: false,
  ...o,
});

describe('[CB-01] voice cost and Intake -> Paid', () => {
  it('Yellow needs the minimum of 25 paid carts: 24 over the line is Green, 25 is Yellow', () => {
    const over = (carts: number) => cb01({ paidCarts7d: carts, voiceCostUsd7d: 4.76 * carts });
    expect(evaluateCb01(over(24)).state).toBe('GREEN');
    expect(evaluateCb01(over(25)).state).toBe('YELLOW');
  });
  it('the line itself ($4.75 per paid cart) is not over it', () => {
    expect(evaluateCb01(cb01({ paidCarts7d: 100, voiceCostUsd7d: 475 })).state).toBe('GREEN');
    expect(evaluateCb01(cb01({ paidCarts7d: 100, voiceCostUsd7d: 475.01 })).state).toBe('YELLOW');
  });
  it('a daily voice spend above $40 is Yellow with no minimum sample, $40 exactly is not', () => {
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 40 })).state).toBe('GREEN');
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 40.01 })).state).toBe('YELLOW');
  });
  it('Red: daily above $50, or $150 under the Seed flag; and Intake -> Paid below 12% from 25 intakes', () => {
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 50 })).state).toBe('YELLOW');
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 50.01 })).state).toBe('RED');
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 149, seedThresholds: true })).state).toBe('YELLOW');
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 150.01, seedThresholds: true })).state).toBe('RED');
    expect(evaluateCb01(cb01({ intakeCompleted7d: 24, intakePaid7d: 0 })).state).toBe('GREEN');
    expect(evaluateCb01(cb01({ intakeCompleted7d: 25, intakePaid7d: 2 })).state).toBe('RED'); // 8%
    expect(evaluateCb01(cb01({ intakeCompleted7d: 25, intakePaid7d: 3 })).state).toBe('GREEN'); // 3 / 25 = 12%: the line itself
  });
  it('12% exactly is not below the line (100 intakes, 12 paid)', () => {
    expect(evaluateCb01(cb01({ intakeCompleted7d: 100, intakePaid7d: 12 })).state).toBe('GREEN');
    expect(evaluateCb01(cb01({ intakeCompleted7d: 100, intakePaid7d: 11 })).state).toBe('RED');
  });
  it('RED trips cold_utm_chat_first and only RED does', () => {
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 60 })).tripFlags).toEqual(['cold_utm_chat_first']);
    expect(evaluateCb01(cb01({ voiceCostUsd24h: 45 })).tripFlags).toEqual([]);
  });
});

const cb02 = (attempts: number, approved: number): Cb02Input => ({
  attempts72h: attempts,
  approved72h: approved,
  failingBins: ['412345', '456789'],
});
describe('[CB-02] first-attempt AZ card approval', () => {
  it('a rate below the line needs 10 attempts: 9 declined attempts are Green, 10 are Red', () => {
    expect(evaluateCb02(cb02(9, 0)).state).toBe('GREEN');
    expect(evaluateCb02(cb02(10, 0)).state).toBe('RED');
  });
  it('80% exactly is Green, 72% exactly is Yellow, below 72% is Red', () => {
    expect(evaluateCb02(cb02(10, 8)).state).toBe('GREEN');
    expect(evaluateCb02(cb02(25, 18)).state).toBe('YELLOW'); // 72%
    expect(evaluateCb02(cb02(25, 19)).state).toBe('YELLOW'); // 76%
    expect(evaluateCb02(cb02(25, 17)).state).toBe('RED'); // 68%
  });
  it('carries the failing BINs (at most five) and trips no flag', () => {
    const e = evaluateCb02({ attempts72h: 20, approved72h: 5, failingBins: ['1', '2', '3', '4', '5', '6'] });
    expect(e.metrics['failing_bins']).toEqual(['1', '2', '3', '4', '5']);
    expect(e.tripFlags).toEqual([]);
  });
});

const channel = (o: Partial<{ s7: number; c7: number; s14: number; c14: number }> = {}) => ({
  channel: 'meta',
  spendUsd7d: o.s7 ?? 0,
  customers7d: o.c7 ?? 0,
  spendUsd14d: o.s14 ?? 0,
  customers14d: o.c14 ?? 0,
});
describe('[CB-03] channel CAC', () => {
  it('Yellow needs $250 of 7-day spend: $249.99 is Green, $250 with no customer is Yellow', () => {
    expect(evaluateCb03({ channels: [channel({ s7: 249.99 })] }).state).toBe('GREEN');
    expect(evaluateCb03({ channels: [channel({ s7: 250 })] }).state).toBe('YELLOW');
  });
  it('a CAC of exactly $55 is not above the line, one cent more is', () => {
    expect(evaluateCb03({ channels: [channel({ s7: 275, c7: 5 })] }).state).toBe('GREEN');
    expect(evaluateCb03({ channels: [channel({ s7: 275.01, c7: 5 })] }).state).toBe('YELLOW');
  });
  it('Red: 14-day CAC above $75 from $500 of spend; RED trips retarget_only_30pct', () => {
    expect(evaluateCb03({ channels: [channel({ s14: 499.99, c14: 0 })] }).state).toBe('GREEN');
    const red = evaluateCb03({ channels: [channel({ s14: 500, c14: 6 })] }); // CAC 83.33
    expect(red.state).toBe('RED');
    expect(red.tripFlags).toEqual(['retarget_only_30pct']);
    expect(evaluateCb03({ channels: [channel({ s14: 600, c14: 8 })] }).state).toBe('GREEN'); // exactly $75
  });
  it('no spend row at all (the dormant state: no spend-entry route yet) is Green', () => {
    expect(evaluateCb03({ channels: [] }).state).toBe('GREEN');
  });
  it('the worst channel decides', () => {
    const e = evaluateCb03({
      channels: [channel({ s7: 300, c7: 10 }), { ...channel({ s14: 800, c14: 1 }), channel: 'tiktok' }],
    });
    expect(e.state).toBe('RED');
    expect(e.metrics['red_channels']).toEqual(['tiktok']);
  });
});

const spec = (o: Partial<SpecSignal> = {}): SpecSignal => ({
  nodeKey: 'pw-edu-pl:cs-bsc:2027-FALL',
  season: '2027-FALL',
  items30d: 0,
  cashRefundedItems30d: 0,
  scenarioAEvents30d: 0,
  ...o,
});
describe('[CB-04] refund rate and Scenario A on one spec', () => {
  it('the rate needs 30 items: 29 items with every item refunded is Green, 30 is Red', () => {
    expect(evaluateCb04({ specs: [spec({ items30d: 29, cashRefundedItems30d: 29 })] }).state).toBe('GREEN');
    expect(evaluateCb04({ specs: [spec({ items30d: 30, cashRefundedItems30d: 30 })] }).state).toBe('RED');
  });
  it('2.0% exactly is Green, above it Yellow; 3.5% exactly is Yellow, above it Red', () => {
    expect(evaluateCb04({ specs: [spec({ items30d: 100, cashRefundedItems30d: 2 })] }).state).toBe('GREEN');
    expect(evaluateCb04({ specs: [spec({ items30d: 100, cashRefundedItems30d: 3 })] }).state).toBe('YELLOW');
    expect(evaluateCb04({ specs: [spec({ items30d: 200, cashRefundedItems30d: 7 })] }).state).toBe('YELLOW');
    expect(evaluateCb04({ specs: [spec({ items30d: 200, cashRefundedItems30d: 8 })] }).state).toBe('RED');
  });
  it('[M-3 a-c] Scenario A is counted per EVENT (section 6 L172): 1 event on one spec is Green, 2 Yellow, 3 Red', () => {
    expect(evaluateCb04({ specs: [spec({ scenarioAEvents30d: 1 })] }).state).toBe('GREEN');
    expect(evaluateCb04({ specs: [spec({ scenarioAEvents30d: 2 })] }).state).toBe('YELLOW');
    expect(evaluateCb04({ specs: [spec({ scenarioAEvents30d: 3 })] }).state).toBe('RED');
  });
  it('[M-3 d] Scenario A needs no sample: 10 items sold (under the 30-item minimum) and 3 events is Red at once', () => {
    const e = evaluateCb04({ specs: [spec({ items30d: 10, scenarioAEvents30d: 3 })] });
    expect(e.state).toBe('RED');
    expect(e.redSpecs).toHaveLength(1);
  });
  it('[M-3 e] the rate and the pattern are separate branches: 100 items with 2 cash refunds (2.0%, not above) and no Scenario A event is Green', () => {
    expect(
      evaluateCb04({ specs: [spec({ items30d: 100, cashRefundedItems30d: 2, scenarioAEvents30d: 0 })] })
        .state,
    ).toBe('GREEN');
  });
  it('the signals of two specs do not add up: 2 + 2 Scenario A on different specs is Yellow, not Red', () => {
    const e = evaluateCb04({
      specs: [spec({ scenarioAEvents30d: 2 }), spec({ nodeKey: 'other:2027-FALL', scenarioAEvents30d: 2 })],
    });
    expect(e.state).toBe('YELLOW');
    expect(e.redSpecs).toEqual([]);
  });
  it('names exactly the RED specs for the quarantine', () => {
    const red = spec({ nodeKey: 'a:2027-FALL', scenarioAEvents30d: 3 });
    const e = evaluateCb04({ specs: [red, spec({ nodeKey: 'b:2027-FALL', scenarioAEvents30d: 2 })] });
    expect(e.redSpecs).toEqual([red]);
  });
});

const cb05 = (o: Partial<Cb05Input> = {}): Cb05Input => ({
  retainedGrossEurCents: { AZ: 0, UA: 0 },
  uahPerEur: 40,
  marketsWithoutVatTin: [],
  ...o,
});
describe('[CB-05] calendar-year retained gross (1.08 USD/EUR)', () => {
  it('AZ: $6,000 is Yellow, a cent under is Green; $8,500 is Red, a cent under is Yellow', () => {
    // 555556 EUR cents * 1.08 = $6,000.0048; 555555 -> $5,999.994
    expect(evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 555_555, UA: 0 } })).state).toBe('GREEN');
    expect(evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 555_556, UA: 0 } })).state).toBe('YELLOW');
    expect(evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 787_037, UA: 0 } })).state).toBe('YELLOW');
    const red = evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 787_038, UA: 0 } }));
    expect(red.state).toBe('RED');
    expect(red.tripFlags).toEqual(['market_block_az']);
  });
  it('UA: 750k UAH is Yellow, 900k UAH is Red (at the configured rate)', () => {
    expect(evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 0, UA: 1_874_999 } })).state).toBe('GREEN');
    expect(evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 0, UA: 1_875_000 } })).state).toBe('YELLOW');
    const red = evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 0, UA: 2_250_000 } }));
    expect(red.state).toBe('RED');
    expect(red.tripFlags).toEqual(['market_block_ua']);
  });
  it('with no UAH rate configured the UA line is unmeasurable, says so, and never trips', () => {
    const e = evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 0, UA: 999_999_999 }, uahPerEur: null }));
    expect(e.state).toBe('GREEN');
    expect(e.metrics['ua_fx_configured']).toBe(false);
    // M-2: the board never calls an unmeasurable half GREEN; FAILING CONTROL: with a rate the same half is measured and says GREEN / YELLOW / RED
    expect(e.metrics['ua_line']).toBe('NOT_CONFIGURED');
    const measured = (ua: number) =>
      evaluateCb05(cb05({ retainedGrossEurCents: { AZ: 0, UA: ua }, uahPerEur: 40 })).metrics['ua_line'];
    expect([measured(0), measured(1_900_000), measured(2_250_000)]).toEqual(['GREEN', 'YELLOW', 'RED']);
  });
  it('a KZ / GE / UZ order without its vat_tin is Red at once and blocks exactly that market', () => {
    const e = evaluateCb05(cb05({ marketsWithoutVatTin: ['KZ', 'UZ'] }));
    expect(e.state).toBe('RED');
    expect(e.tripFlags).toEqual(['market_block_kz', 'market_block_uz']);
  });
});

const cb06 = (o: Partial<Cb06Input>): Cb06Input => ({
  orders30d: 0,
  chargebacks30d: 0,
  paidOrdersLifetime: 1000,
  ...o,
});
describe('[CB-06] non-inquiry chargebacks', () => {
  it('the rate rules need 20 orders: 19 orders with 1 chargeback is Green once the book is past 300, 20 is Red', () => {
    expect(evaluateCb06(cb06({ orders30d: 19, chargebacks30d: 1 })).state).toBe('GREEN');
    expect(evaluateCb06(cb06({ orders30d: 20, chargebacks30d: 1 })).state).toBe('RED'); // 5%
  });
  it('0.30% exactly is Green, above it Yellow; 0.60% exactly is Yellow, above it Red', () => {
    expect(evaluateCb06(cb06({ orders30d: 1000, chargebacks30d: 3 })).state).toBe('GREEN');
    expect(evaluateCb06(cb06({ orders30d: 1000, chargebacks30d: 4 })).state).toBe('YELLOW');
    expect(evaluateCb06(cb06({ orders30d: 1000, chargebacks30d: 6 })).state).toBe('YELLOW');
    expect(evaluateCb06(cb06({ orders30d: 1000, chargebacks30d: 7 })).state).toBe('RED');
  });
  it('while the book is under 300 orders, 1 chargeback is Yellow and 2 are Red with no sample minimum', () => {
    expect(evaluateCb06(cb06({ orders30d: 5, chargebacks30d: 1, paidOrdersLifetime: 299 })).state).toBe(
      'YELLOW',
    );
    expect(evaluateCb06(cb06({ orders30d: 5, chargebacks30d: 2, paidOrdersLifetime: 299 })).state).toBe(
      'RED',
    );
    expect(evaluateCb06(cb06({ orders30d: 5, chargebacks30d: 2, paidOrdersLifetime: 300 })).state).toBe(
      'GREEN',
    );
  });
  it('RED trips scale_pause', () => {
    expect(evaluateCb06(cb06({ orders30d: 1000, chargebacks30d: 7 })).tripFlags).toEqual(['scale_pause']);
  });
});

describe('what a state asks of people', () => {
  it('pages: P0 at RED for CB-01 / 05 / 06, P1 from YELLOW for CB-02 / 03, CB-04 pages through its lock', () => {
    expect(ticketPriority('CB-01', 'YELLOW')).toBeNull();
    expect(ticketPriority('CB-01', 'RED')).toBe('P0');
    expect(ticketPriority('CB-05', 'RED')).toBe('P0');
    expect(ticketPriority('CB-06', 'RED')).toBe('P0');
    expect(ticketPriority('CB-02', 'YELLOW')).toBe('P1');
    expect(ticketPriority('CB-03', 'RED')).toBe('P1');
    expect(ticketPriority('CB-04', 'RED')).toBeNull();
    expect(ticketPriority('CB-02', 'GREEN')).toBeNull();
  });
  it('a page is due only when the state gets worse', () => {
    expect(isEscalation('GREEN', 'YELLOW')).toBe(true);
    expect(isEscalation('YELLOW', 'RED')).toBe(true);
    expect(isEscalation('RED', 'RED')).toBe(false);
    expect(isEscalation('RED', 'YELLOW')).toBe(false);
  });
});

// ---- the WF-15 pass ----------------------------------------------------------------------------------------------------------------------------------------
const GREEN_INPUTS = {
  cb01: () => Promise.resolve(cb01()),
  cb02: () => Promise.resolve(cb02(0, 0)),
  cb03: () => Promise.resolve({ channels: [] }),
  cb04: () => Promise.resolve({ specs: [] }),
  cb04PaidFlags: () => Promise.resolve([]),
  cb05: () => Promise.resolve({ retainedGrossEurCents: { AZ: 0, UA: 0 }, marketsWithoutVatTin: [] }),
  cb06: () => Promise.resolve(cb06({})),
} satisfies BreakerInputsPort;

function harness(
  over: {
    inputs?: Partial<BreakerInputsPort>;
    stored?: Partial<Record<BreakerId, BreakerState>>;
    claim?: boolean;
    recordFails?: BreakerId;
    aiSpend?: AiSpendInputsPort;
    now?: Date;
  } = {},
) {
  const raised: Incident[] = [];
  const once = onceIncidents();
  const recorded: BreakerEvaluation[] = [];
  const filed: SpecSignal[] = [];
  const reaudited: PaidFlagSignal[] = [];
  const logs: Record<string, unknown>[] = [];
  let released = 0;
  const wf = new Wf15({
    inputs: { ...GREEN_INPUTS, ...over.inputs },
    breakers: {
      current: () =>
        Promise.resolve(new Map(Object.entries(over.stored ?? {}) as [BreakerId, BreakerState][])),
      record: (e) => {
        if (e.id === over.recordFails) return Promise.reject(new Error('db down'));
        recorded.push(e);
        return Promise.resolve(e.state);
      },
    } satisfies BreakerStatePort,
    quarantine: {
      file: (s) => {
        filed.push(s);
        return Promise.resolve({ requestId: 'r', dedupeKey: 'k', inserted: true });
      },
    } satisfies Cb04QuarantinePort,
    reaudit: { request: (f) => (reaudited.push(f), Promise.resolve()) } satisfies PaidFlagReauditPort,
    incidents: { raise: (i: Incident) => (raised.push(i), Promise.resolve()) } as unknown as IncidentSinkPort,
    onceIncidents: once.port,
    aiSpend: over.aiSpend ?? QUIET_AI_SPEND,
    experiments: QUIET_EXPERIMENTS,
    rateLimit: {
      startCooldown: () => Promise.resolve(over.claim ?? true),
      endCooldown: () => ((released += 1), Promise.resolve()),
    } as never,
    uahPerEur: 40,
    now: () => over.now ?? new Date('2027-01-10T23:59:00.000Z'),
    log: (e) => logs.push(e),
  });
  return { wf, raised, once: once.raised, recorded, filed, reaudited, released: () => released, logs };
}

describe('[WF-15] one pass', () => {
  it('evaluates the six breakers, records each, pages nothing when everything is Green', async () => {
    const h = harness();
    const report = await h.wf.run();
    expect(report.ran).toBe(true);
    expect(h.recorded.map((e) => e.id)).toEqual([...BREAKER_IDS]);
    expect(h.raised).toEqual([]);
  });
  it('another replica holds the claim: nothing is read, recorded or paged', async () => {
    const h = harness({ claim: false });
    expect((await h.wf.run()).ran).toBe(false);
    expect(h.recorded).toEqual([]);
  });
  it('a RED CB-06 pages P0 once: the next pass over the same RED state pages nothing (RED is sticky in the database)', async () => {
    const red = { cb06: () => Promise.resolve(cb06({ orders30d: 1000, chargebacks30d: 7 })) };
    const first = harness({ inputs: red });
    await first.wf.run();
    expect(first.raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P0 BREAKER_TRIPPED']);
    expect(first.recorded.find((e) => e.id === 'CB-06')?.tripFlags).toEqual(['scale_pause']);
    const again = harness({ inputs: red, stored: { 'CB-06': 'RED' } });
    await again.wf.run();
    expect(again.raised).toEqual([]);
  });
  it('CB-04 RED files one quarantine per RED spec', async () => {
    const a = spec({ nodeKey: 'a:2027-FALL', scenarioAEvents30d: 3 });
    const h = harness({
      inputs: { cb04: () => Promise.resolve({ specs: [a, spec({ nodeKey: 'b:2027-FALL' })] }) },
    });
    await h.wf.run();
    expect(h.filed).toEqual([a]);
  });
  it('one breaker failing does not stop the others, is reported P1 and gives the claim back', async () => {
    const h = harness({ recordFails: 'CB-03' });
    const report = await h.wf.run();
    expect(report.failed).toEqual(['CB-03']);
    expect(h.recorded.map((e) => e.id)).toEqual(['CB-01', 'CB-02', 'CB-04', 'CB-05', 'CB-06']);
    expect(h.released()).toBe(1);
  });
  it('the page is raised BEFORE the record: a crash between them repeats an idempotent ticket, never loses the page', async () => {
    const order: string[] = [];
    const wf = new Wf15({
      inputs: { ...GREEN_INPUTS, cb06: () => Promise.resolve(cb06({ orders30d: 1000, chargebacks30d: 7 })) },
      breakers: {
        current: () => Promise.resolve(new Map()),
        record: (e) => (order.push(`record ${e.id}`), Promise.resolve(e.state)),
      },
      quarantine: { file: () => Promise.reject(new Error('unused')) },
      reaudit: { request: () => Promise.reject(new Error('unused')) },
      incidents: { raise: () => (order.push('raise'), Promise.resolve()) } as unknown as IncidentSinkPort,
      onceIncidents: QUIET_ONCE,
      aiSpend: QUIET_AI_SPEND,
      experiments: QUIET_EXPERIMENTS,
      rateLimit: {
        startCooldown: () => Promise.resolve(true),
        endCooldown: () => Promise.resolve(),
      } as never,
      uahPerEur: null,
      now: () => new Date(),
      log: () => undefined,
    });
    await wf.run();
    expect(order.indexOf('raise')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('raise')).toBeLessThan(order.indexOf('record CB-06'));
  });
});

describe('[ENG-T8 P8a][WF-15] AI_BUDGET_OVERSPEND and VOICE_CALL_BUDGET_BREACH', () => {
  const spendPages = (raised: readonly Incident[]) =>
    raised.filter((i) => i.category === 'AI_BUDGET_OVERSPEND' || i.category === 'VOICE_CALL_BUDGET_BREACH');
  it('CONTROL: a quiet ledger raises nothing and reports zero', async () => {
    const h = harness();
    expect((await h.wf.run()).aiSpend).toEqual({ overspend: 0, voiceBreach: 0 });
    expect(spendPages(h.once)).toEqual([]);
  });
  it('one P1 per overspent call and one per breached voice call, with the call key, what was booked and the limit, and a stable dedupe key per call', async () => {
    const spend = aiSpendInputs({
      budgeted: [
        { callKey: 'baseline:b1', bookedUsd: 4.2, capUsd: 3 },
        { callKey: 'baseline:ok', bookedUsd: 1, capUsd: 3 },
      ],
      voice: [
        { callKey: 'voice:s1', bookedUsd: 0.9, capUsd: null },
        { callKey: 'voice:s2', bookedUsd: 0.5, capUsd: null },
      ],
    });
    const first = harness({ aiSpend: spend });
    const report = await first.wf.run();
    expect(report.aiSpend).toEqual({ overspend: 1, voiceBreach: 1 });
    const pages = spendPages(first.once);
    expect(pages.map((p) => [p.priority, p.category])).toEqual([
      ['P1', 'AI_BUDGET_OVERSPEND'],
      ['P1', 'VOICE_CALL_BUDGET_BREACH'],
    ]);
    expect(pages.map((p) => 'summary' in p && p.summary)).toEqual([
      { callKey: 'baseline:b1', bookedUsd: 4.2, limitUsd: 3 },
      { callKey: 'voice:s1', bookedUsd: 0.9, limitUsd: 0.79 },
    ]);
    // the same facts on the next pass give the same dedupe keys (an open ticket absorbs them), another call gives another key
    const second = harness({ aiSpend: spend });
    await second.wf.run();
    expect(spendPages(second.once).map((p) => p.dedupeKey)).toEqual(pages.map((p) => p.dedupeKey));
    expect(new Set(pages.map((p) => p.dedupeKey)).size).toBe(2);
    expect(first.recorded.map((e) => e.state).every((st) => st === 'GREEN')).toBe(true);
  });
  it('a failing read is logged P1, gives the claim back, and never stops the breakers', async () => {
    const h = harness({
      aiSpend: {
        budgetedCalls: () => Promise.reject(new Error('db down')),
        voiceCalls: () => Promise.resolve([]),
      },
    });
    const report = await h.wf.run();
    expect(report.aiSpend).toBe('FAILED');
    expect(report.failed).toEqual([]);
    expect(h.recorded.map((e) => e.id)).toEqual([...BREAKER_IDS]);
    expect(h.released()).toBe(1);
    expect(h.logs).toContainEqual({ event: 'WF15_AI_SPEND_WATCH_FAILED', severity: 'P1', error: 'Error' });
  });
});

describe('[ENG-T8 P8b][M-7] the AI-spend paging cap', () => {
  const overspent = (n: number) =>
    aiSpendInputs({
      // call i is i USD above its cap of 1, so the worst are the highest numbers
      budgeted: Array.from({ length: n }, (_, i) => ({
        callKey: `baseline:c${String(i + 1).padStart(4, '0')}`,
        bookedUsd: 2 + i,
        capUsd: 1,
      })),
      voice: [],
    });
  const summaries = (raised: readonly Incident[]) =>
    raised.filter((i) => i.category === 'AI_BUDGET_OVERSPEND' && 'calls' in (i.summary as object));

  it('10 calls: one P1 per call, as before, and no summary', async () => {
    const h = harness({ aiSpend: overspent(10) });
    expect((await h.wf.run()).aiSpend).toEqual({ overspend: 10, voiceBreach: 0 });
    expect(h.once).toHaveLength(10);
    expect(summaries(h.once)).toEqual([]);
  });

  it('11 calls: exactly one P1 summary and no individual page, with n, the total excess and the ten worst keys, worst first', async () => {
    const h = harness({ aiSpend: overspent(11) });
    expect((await h.wf.run()).aiSpend).toEqual({ overspend: 11, voiceBreach: 0 });
    expect(h.once).toEqual([
      {
        priority: 'P1',
        category: 'AI_BUDGET_OVERSPEND',
        dedupeKey: 'ai-overspend-flood:2027-01-10:over-10',
        summary: {
          calls: 11,
          excessUsd: 66,
          worstCallKeys: [11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(
            (i) => `baseline:c${String(i).padStart(4, '0')}`,
          ),
        },
      },
    ]);
  });

  it('the summary key is category + UTC day + size step: 11, 101 and 1001 calls, another day, and the voice category each give their own', async () => {
    const key = async (n: number, now?: Date) => {
      const h = harness({ aiSpend: overspent(n), ...(now === undefined ? {} : { now }) });
      await h.wf.run();
      expect(h.once).toHaveLength(1);
      return h.once[0]?.dedupeKey;
    };
    expect(await key(11)).toBe('ai-overspend-flood:2027-01-10:over-10');
    expect(await key(100)).toBe('ai-overspend-flood:2027-01-10:over-10');
    expect(await key(101)).toBe('ai-overspend-flood:2027-01-10:over-100');
    expect(await key(1001)).toBe('ai-overspend-flood:2027-01-10:over-1000');
    expect(await key(11, new Date('2027-01-11T00:00:00.000Z'))).toBe('ai-overspend-flood:2027-01-11:over-10');
    const voice = harness({
      aiSpend: aiSpendInputs({
        budgeted: [],
        voice: Array.from({ length: 11 }, (_, i) => ({ callKey: `voice:v${i}`, bookedUsd: 1, capUsd: null })),
      }),
    });
    await voice.wf.run();
    expect(voice.once.map((i) => i.dedupeKey)).toEqual(['voice-call-breach-flood:2027-01-10:over-10']);
  });

  it('n is logged every pass, also when nothing breached and when the pages are capped', async () => {
    for (const n of [0, 101]) {
      const h = harness({ aiSpend: overspent(n) });
      await h.wf.run();
      expect(h.logs).toContainEqual({ event: 'WF15_AI_SPEND_BREACHES', overspend: n, voiceBreach: 0 });
    }
  });
});

// ---- CB-04 paid-flag branch (docs/11 R3; plan ruling 5) ----------------------------------------------------------------------------------------------------
describe('[T7-M-0.1][CB-04 paid-flag] three distinct paid households in 14 days ask for a re-audit, never for a lock', () => {
  const flag = (households14d: number, nodeKey = 'p:2027-FALL'): PaidFlagSignal => ({
    nodeKey,
    season: '2027-FALL',
    households14d,
  });
  it('the threshold is exactly 3 households within 14 days', () => {
    expect([CB04_PAID_FLAG.minHouseholds, CB04_PAID_FLAG.windowDays]).toEqual([3, 14]);
    expect(paidFlagReaudits([flag(2)])).toEqual([]);
    expect(paidFlagReaudits([flag(3)])).toEqual([flag(3)]);
    expect(
      paidFlagReaudits([flag(9, 'b:2027-FALL'), flag(1, 'z:2027-FALL'), flag(3, 'a:2027-FALL')]).map(
        (s) => s.nodeKey,
      ),
    ).toEqual(['a:2027-FALL', 'b:2027-FALL']);
  });
  it('it is NOT a breaker state: a spec with any number of flags and no refund or Scenario A signal stays GREEN, and the evaluation names no red spec', () => {
    const quiet = spec({ items30d: 100, cashRefundedItems30d: 0, scenarioAEvents30d: 0 });
    expect(specState(quiet)).toBe('GREEN');
    const e = evaluateCb04({ specs: [quiet] });
    expect([e.state, e.redSpecs]).toEqual(['GREEN', []]);
  });
  it('WF-15 asks for the re-audit of exactly the flagged specs, quarantines nothing and records CB-04 GREEN (CONTROL: no flags -> no request)', async () => {
    const quiet = harness();
    await quiet.wf.run();
    expect(quiet.reaudited).toEqual([]);
    const h = harness({
      inputs: { cb04PaidFlags: () => Promise.resolve([flag(3), flag(2, 'q:2027-FALL')]) },
    });
    await h.wf.run();
    expect(h.reaudited).toEqual([flag(3)]);
    expect(h.filed).toEqual([]);
    expect(h.recorded.find((e) => e.id === 'CB-04')?.state).toBe('GREEN');
    expect(h.raised).toEqual([]);
  });
});
