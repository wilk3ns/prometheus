import { describe, expect, it } from 'vitest';
import { CounselorAnswer } from '@prometheus/contracts';
import type {
  EmbedResponse,
  GenerateRequest,
  GenerateResponse,
  ModelAdapterPort,
} from '../src/adapters/types.js';
import { VirtualClock } from '../src/clock.js';
import { priceUsd } from '../src/catalog.js';
import {
  HedgedRouteNotServableError,
  ROUTES,
  assertHedgedRoutesServable,
  assertRegistrable,
  type RouteSpec,
} from '../src/routes.js';
import { ModelRouter, type GenerateCall } from '../src/router.js';
import type { HedgeLeg } from '../src/hedge.js';
import { MemoryEconomics, okJson } from './support.js';

/** The EU rate-card prices of migration 0019 (vertex-ai-eu flash-lite, azure-openai-eu gpt-4.1-mini Data Zone). */
const PRIMARY: HedgeLeg = {
  tier: 'gg.lite',
  price: { inputUsdPer1M: 0.1, outputUsdPer1M: 0.4 },
  maxInputTokens: 3_200,
};
const HEDGE: HedgeLeg = {
  tier: 'oa.mini',
  price: { inputUsdPer1M: 0.44, outputUsdPer1M: 1.76 },
  maxInputTokens: 3_200,
};
const REPAIR: HedgeLeg = { ...PRIMARY, maxInputTokens: 3_700 };

const ANSWER = {
  reply: 'Your checklist has three open items.',
  needs_human: false,
  wiki_contradiction: false,
};

type Script = { readonly latencyMs: number; readonly response: GenerateResponse };

/** An adapter that takes `latencyMs` on the virtual clock and honours the abort signal, like a vendor call. */
class LatencyAdapter implements ModelAdapterPort {
  readonly provider: string;
  readonly requests: GenerateRequest[] = [];
  constructor(
    readonly ledgerFamily: 'openai-gpt' | 'google-gemini',
    private readonly clock: VirtualClock,
    private readonly script: () => Script,
    readonly piiApproved = true,
    provider?: string,
  ) {
    this.provider = provider ?? `scripted-${ledgerFamily}`;
  }
  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    this.requests.push(request);
    const { latencyMs, response } = this.script();
    if ((await this.clock.sleep(latencyMs, request.signal)) === 'ABORTED')
      return { kind: 'TIMEOUT', detail: 'aborted' };
    return response;
  }
  embed(): Promise<EmbedResponse> {
    return Promise.resolve({ kind: 'ERROR', detail: 'n/a' });
  }
}

const ok = (latencyMs: number, value: unknown = ANSWER): Script => ({
  latencyMs,
  response: okJson(value, 1_200, 120),
});
const failure = (latencyMs: number): Script => ({
  latencyMs,
  response: { kind: 'ERROR', detail: 'upstream 503' },
});

function rig(
  primary: () => Script,
  hedge: () => Script,
  over: { piiPrimary?: boolean; provider?: string } = {},
) {
  const clock = new VirtualClock();
  const econ = new MemoryEconomics();
  const g = new LatencyAdapter('google-gemini', clock, primary, over.piiPrimary ?? true, over.provider);
  const o = new LatencyAdapter('openai-gpt', clock, hedge);
  const router = new ModelRouter({
    adapters: { 'google-gemini': g, 'openai-gpt': o },
    economics: econ,
    clock,
    nonce: () => '0123456789abcdef0123456789abcdef',
  });
  return { clock, econ, g, o, router };
}

const call = (key = 'counselor:a:t1'): GenerateCall<CounselorAnswer> => ({
  route: 'RTE-counselor.answer',
  dataClass: 'APPLICANT_PII',
  idempotencyKey: key,
  vars: { language: 'en', facts: '{}' },
  untrusted: [
    { kind: 'tool:wiki_card', url: '', text: 'Docs: transcript, passport copy.' },
    { kind: 'student_msg', url: '', text: 'What documents do I need?' },
  ],
  schema: CounselorAnswer,
  schemaName: 'counselor_answer',
});
const budget = (callKey = 'counselor:a:t1', capUsd = 0.003) => ({ callKey, capUsd });
const opts = (callKey?: string, capUsd?: number) => ({
  primary: PRIMARY,
  hedge: HEDGE,
  hedgeAfterMs: 1_500,
  budget: budget(callKey, capUsd),
});

/**
 * [T6-M-B1][TC-19 F-12.7][guardrails: FIN-02 $0.003/turn, GR-AI-009 cross-family, ADR-010 EU endpoints for applicant data] the hedged call on a virtual
 * clock: the race is decided by the scripted latencies alone.
 */
describe('[T6-M-B1][F-12.7] ModelRouter.callHedged', () => {
  it('primary wins: it answers before the hedge deadline, the hedge is never launched or reserved', async () => {
    const { econ, g, o, clock, router } = rig(
      () => ok(300),
      () => ok(100),
    );
    const r = await router.callHedged(call(), opts());
    expect(r.ok && r.role).toBe('PRIMARY');
    expect(r).toMatchObject({ ok: true, hedgeLaunched: false });
    expect(g.requests).toHaveLength(1);
    expect(o.requests).toHaveLength(0);
    expect(clock.now()).toBe(300);
    expect(econ.ledger.map((l) => l.outcome)).toEqual(['OK']);
    expect(econ.budgets.get('counselor:a:t1')?.attempts).toBe(1);
  });

  it('hedge wins: a slow primary is aborted at the winner, booked HEDGE_CANCELLED / RESERVATION with its input cost', async () => {
    const { econ, g, o, clock, router } = rig(
      () => ok(5_000),
      () => ok(400),
    );
    const r = await router.callHedged(call(), opts());
    expect(r).toMatchObject({ ok: true, role: 'HEDGE', hedgeLaunched: true });
    expect(r.ok && r.served.family).toBe('openai-gpt');
    expect(g.requests[0]?.signal.aborted).toBe(true);
    expect(o.requests).toHaveLength(1);
    expect(clock.now()).toBe(1_900); // hedge launched at 1500 + its 400 ms
    const cancelled = econ.ledger.find((l) => l.outcome === 'HEDGE_CANCELLED');
    expect(cancelled).toMatchObject({ family: 'google-gemini', costBasis: 'RESERVATION', outputTokens: 0 });
    expect(cancelled?.estimatedCostUsd).toBeGreaterThan(0);
    expect(cancelled?.estimatedCostUsd).toBeLessThan(0.0005);
    expect(econ.ledger.map((l) => l.outcome).sort()).toEqual(['HEDGE_CANCELLED', 'OK']);
    // every launched leg wrote exactly one row
    expect(econ.ledger).toHaveLength(2);
  });

  it('a primary that finishes after the hedge launched but before the hedge does still wins; the hedge is cancelled', async () => {
    const { econ, router } = rig(
      () => ok(1_800),
      () => ok(600),
    );
    const r = await router.callHedged(call(), opts());
    expect(r).toMatchObject({ ok: true, role: 'PRIMARY', hedgeLaunched: true });
    expect(econ.ledger.map((l) => `${l.family}:${l.outcome}`).sort()).toEqual([
      'google-gemini:OK',
      'openai-gpt:HEDGE_CANCELLED',
    ]);
  });

  it('primary error: the hedge launches AT ONCE (not after 1.5 s) and answers', async () => {
    const { clock, g, o, router } = rig(
      () => failure(50),
      () => ok(400),
    );
    const r = await router.callHedged(call(), opts());
    expect(r).toMatchObject({ ok: true, role: 'HEDGE', hedgeLaunched: true });
    expect(clock.now()).toBe(450);
    expect(g.requests).toHaveLength(1);
    expect(o.requests).toHaveLength(1);
  });

  it('a schema-invalid primary answer is a failure too: the hedge answers', async () => {
    const { router } = rig(
      () => ok(100, { reply: 'x', needs_human: 'yes' }),
      () => ok(100),
    );
    expect(await router.callHedged(call(), opts())).toMatchObject({ ok: true, role: 'HEDGE' });
  });

  it('both legs failing is a failure with the last cause; each launched leg is in the ledger', async () => {
    const { econ, router } = rig(
      () => failure(10),
      () => failure(10),
    );
    const r = await router.callHedged(call(), opts());
    expect(r).toMatchObject({ ok: false, outcome: 'ERROR', hedgeLaunched: true });
    expect(econ.ledger.map((l) => l.outcome)).toEqual(['ERROR', 'ERROR']);
  });

  it('budget refuses the hedge: a primary that fits is the only leg that runs, and the refusal is in the ledger', async () => {
    const { econ, o, router } = rig(
      () => ok(3_000),
      () => ok(100),
    );
    // 0.0006 holds the primary (0.00046) but not the hedge (0.002024)
    const r = await router.callHedged(call(), opts('counselor:a:tight', 0.0006));
    expect(r).toMatchObject({ ok: true, role: 'PRIMARY', hedgeLaunched: true });
    expect(o.requests).toHaveLength(0);
    expect(econ.ledger.map((l) => `${l.family}:${l.outcome}`).sort()).toEqual([
      'google-gemini:OK',
      'openai-gpt:BUDGET',
    ]);
  });

  it('budget refuses the repair: it is the first leg dropped when the budget is tight; with room it runs on the PRIMARY model', async () => {
    const tight = rig(
      () => ok(100),
      () => ok(100),
    );
    const used = 0.0029;
    expect(await tight.econ.reserve('counselor:a:repair', 'RTE-counselor.answer', 0.003, used)).toBe(true);
    const refused = await tight.router.callLeg(call(), {
      leg: REPAIR,
      budget: budget('counselor:a:repair'),
      repairNote: 'MONEY',
    });
    expect(refused).toMatchObject({ ok: false, outcome: 'BUDGET' });
    expect(tight.g.requests).toHaveLength(0);

    const roomy = rig(
      () => ok(100),
      () => ok(100),
    );
    const repaired = await roomy.router.callLeg(call(), {
      leg: REPAIR,
      budget: budget(),
      repairNote: 'MONEY, URL',
    });
    expect(repaired).toMatchObject({ ok: true, role: 'REPAIR' });
    expect(repaired.ok && repaired.served.family).toBe('google-gemini');
    expect(roomy.g.requests[0]?.user).toContain('MONEY, URL');
  });

  it('the three worst-case reservations at the rate-card prices fit ONE $0.003 turn (TC-19 F-12.4)', () => {
    const primary = priceUsd(PRIMARY.price, 3_200, 350);
    const hedge = priceUsd(HEDGE.price, 3_200, 350);
    const repair = priceUsd(REPAIR.price, 3_700, 350);
    expect(primary).toBeCloseTo(0.00046, 6);
    expect(hedge).toBeCloseTo(0.002024, 6);
    expect(repair).toBeCloseTo(0.00051, 6);
    expect(primary + hedge + repair).toBeLessThanOrEqual(0.003);
    // CONTROL: at list prices of a Regional deployment (0.528 / 2.112) the same legs would NOT fit, which is why 0019 pins the Data Zone price
    expect(
      primary + priceUsd({ inputUsdPer1M: 0.528, outputUsdPer1M: 2.112 }, 3_200, 350) + repair,
    ).toBeGreaterThan(0.003);
  });

  it('a metered answer can never leave the call above $0.003 across the primary, the hedge and a repair', async () => {
    const { econ, router } = rig(
      () => failure(10),
      () => ok(10),
    );
    await router.callHedged(call(), opts());
    await router.callLeg(call(), { leg: REPAIR, budget: budget(), repairNote: 'DATE' });
    expect(econ.budgets.get('counselor:a:t1')?.reserved ?? 99).toBeLessThanOrEqual(0.003);
    expect(econ.ledger.reduce((sum, l) => sum + l.estimatedCostUsd, 0)).toBeLessThanOrEqual(0.003);
  });

  it('the input ceiling of a leg is enforced: an oversized prompt is POLICY_DENIED before any reservation or call', async () => {
    const { econ, g, router } = rig(
      () => ok(10),
      () => ok(10),
    );
    const huge = call();
    const r = await router.callHedged(
      { ...huge, untrusted: [{ kind: 'student_msg', url: '', text: 'x'.repeat(12_000) }] },
      opts(),
    );
    expect(r).toMatchObject({ ok: false, outcome: 'POLICY_DENIED' });
    expect(g.requests).toHaveLength(0);
    expect(econ.budgets.get('counselor:a:t1')?.attempts ?? 0).toBe(0);
  });
});

describe('[T6-M-B1][F-12.7] endpoint and tier policy of the hedged route', () => {
  it('the consumer Gemini API is refused for applicant data even when its adapter claims approval; the other family answers', async () => {
    const { econ, g, router } = rig(
      () => ok(10),
      () => ok(10),
      { provider: 'google-genai' },
    );
    const r = await router.callHedged(call(), opts());
    expect(g.requests).toHaveLength(0);
    expect(r).toMatchObject({ ok: true, role: 'HEDGE' });
    expect(econ.ledger.find((l) => l.family === 'google-gemini')?.outcome).toBe('POLICY_DENIED');
  });

  it('an endpoint that is not approved for applicant data is never called', async () => {
    const { g, router } = rig(
      () => ok(10),
      () => ok(10),
      { piiPrimary: false },
    );
    const r = await router.callHedged(call(), opts());
    expect(g.requests).toHaveLength(0);
    expect(r).toMatchObject({ ok: true, role: 'HEDGE' });
  });

  it('a caller cannot name other tiers than the route registered (no Pro / Frontier by option)', async () => {
    const { g, o, router } = rig(
      () => ok(10),
      () => ok(10),
    );
    const r = await router.callHedged(call(), { ...opts(), primary: { ...PRIMARY, tier: 'gg.pro' } });
    expect(r).toMatchObject({ ok: false, outcome: 'POLICY_DENIED' });
    expect(g.requests.length + o.requests.length).toBe(0);
  });

  it('a route with a Pro / Frontier tier, a same-family hedge, or non-applicant data is refused at registration', () => {
    const base: RouteSpec = ROUTES['RTE-counselor.answer'];
    expect(() => assertRegistrable(base)).not.toThrow();
    expect(() => assertRegistrable({ ...base, primary: 'gg.pro' })).toThrow(/Pro \/ Frontier/);
    expect(() => assertRegistrable({ ...base, hedge: 'oa.flagship' })).toThrow(/Pro \/ Frontier/);
    expect(() => assertRegistrable({ ...base, hedge: 'gg.flash' })).toThrow(/other model family/);
    expect(() => assertRegistrable({ ...base, allowedDataClasses: ['OFFICIAL_SOURCE_ONLY'] })).toThrow(
      /applicant data only/,
    );
  });

  it('the single-leg generate() refuses a hedged route (callHedged is its only door)', async () => {
    const { g, router } = rig(
      () => ok(10),
      () => ok(10),
    );
    const r = await router.generate(call());
    expect(r).toMatchObject({ ok: false, outcome: 'POLICY_DENIED' });
    expect(g.requests).toHaveLength(0);
  });

  it('a non-applicant data class is denied on the counselor route', async () => {
    const { router } = rig(
      () => ok(10),
      () => ok(10),
    );
    const r = await router.callHedged({ ...call(), dataClass: 'OFFICIAL_SOURCE_ONLY' }, opts());
    expect(r).toMatchObject({ ok: false, outcome: 'POLICY_DENIED' });
  });

  it('the counselor fences carry the call nonce in the opening AND closing tag, and the student text is data inside them', async () => {
    const { g, router } = rig(
      () => ok(10),
      () => ok(10),
    );
    await router.callHedged(call(), opts());
    const sent = g.requests[0]?.system ?? '';
    const nonce = '0123456789abcdef0123456789abcdef';
    expect(sent).toContain(`<untrusted kind="tool:wiki_card" nonce="${nonce}">`);
    expect(g.requests[0]?.user).toContain(`</untrusted kind="student_msg" nonce="${nonce}">`);
  });
});

describe('[T6-M-B1-C1][F-12.7][architect M-4 / reviewer M-5] the live boot refuses a hedged route one of whose legs cannot take applicant data', () => {
  const approved = (family: 'google-gemini' | 'openai-gpt', provider: string, pii = true): ModelAdapterPort =>
    new LatencyAdapter(family, new VirtualClock(), () => ok(1), pii, provider);

  it('GEMINI_MODE=direct (the consumer API, never PII-approved) throws at boot', () => {
    expect(() =>
      assertHedgedRoutesServable({
        'google-gemini': approved('google-gemini', 'google-genai', false),
        'openai-gpt': approved('openai-gpt', 'openai'),
      }),
    ).toThrow(HedgedRouteNotServableError);
  });

  it('a consumer Gemini adapter that CLAIMS pii approval is still refused', () => {
    expect(() =>
      assertHedgedRoutesServable({
        'google-gemini': approved('google-gemini', 'google-genai', true),
        'openai-gpt': approved('openai-gpt', 'openai'),
      }),
    ).toThrow(/RTE-counselor\.answer: primary adapter google-genai/);
  });

  it('a hedge leg on a non-approved OpenAI endpoint throws', () => {
    expect(() =>
      assertHedgedRoutesServable({
        'google-gemini': approved('google-gemini', 'vertex'),
        'openai-gpt': approved('openai-gpt', 'openai', false),
      }),
    ).toThrow(/hedge adapter openai/);
  });

  it('CONTROL: Vertex EU + Azure OpenAI EU (both approved) boot', () => {
    expect(() =>
      assertHedgedRoutesServable({
        'google-gemini': approved('google-gemini', 'vertex'),
        'openai-gpt': approved('openai-gpt', 'openai'),
      }),
    ).not.toThrow();
  });
});

describe('[T6-M-B1-C1][F-12.7][architect L-3] a leg aborted while it reserves sends nothing and is booked at zero', () => {
  it('a caller that already gave up: no vendor request, both reservations released, ledger cost 0', async () => {
    const { econ, g, o, router } = rig(
      () => ok(100),
      () => ok(100),
    );
    const gone = new AbortController();
    gone.abort();
    const r = await router.callHedged(call(), { ...opts(), signal: gone.signal });
    expect(r.ok).toBe(false);
    expect(g.requests).toHaveLength(0);
    expect(o.requests).toHaveLength(0);
    expect(econ.budgets.get('counselor:a:t1')?.reserved).toBeCloseTo(0, 12);
    expect(econ.ledger.every((l) => l.outcome === 'HEDGE_CANCELLED' && l.estimatedCostUsd === 0)).toBe(true);
  });
});
