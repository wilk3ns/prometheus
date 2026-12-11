import {
  ModelRouter,
  type EconomicsPort,
  type GenerateRequest,
  type GenerateResponse,
  type ModelAdapterPort,
  type UsageRecord,
} from '@prometheus/ai';
import { MemoryRateLimiter } from '@prometheus/infra-adapters/local';
import { sha256Hex } from '@prometheus/kernel';
import {
  CounselorService,
  type AccountFacts,
  RouterCounselorModel,
  type CardView,
  type CounselorFactsPort,
  type StoredReply,
} from '../../src/modules/counselor/index.js';
import { APPLICANT, FakeIncidents, MemoryCounselorStore } from './counselor-fakes.js';

/** In-memory `EconomicsPort` with the cap semantics of `econ.call_budget` (mirrors packages/ai/test/support.ts). */
export class MemoryEconomics implements EconomicsPort {
  readonly budgets = new Map<string, { cap: number; reserved: number }>();
  readonly ledger: UsageRecord[] = [];
  reserve(callKey: string, _route: string, capUsd: number, amountUsd: number): Promise<boolean> {
    const b = this.budgets.get(callKey) ?? { cap: capUsd, reserved: 0 };
    this.budgets.set(callKey, b);
    if (b.reserved + amountUsd > b.cap + 1e-12) return Promise.resolve(false);
    b.reserved += amountUsd;
    return Promise.resolve(true);
  }
  settle(callKey: string, reservedUsd: number, actualUsd: number): Promise<{ overCapUsd: number }> {
    const b = this.budgets.get(callKey);
    if (b === undefined) return Promise.resolve({ overCapUsd: 0 });
    const total = Math.max(0, b.reserved - reservedUsd + actualUsd);
    b.reserved = Math.min(b.cap, total);
    return Promise.resolve({ overCapUsd: Math.max(0, total - b.cap) });
  }
  record(u: UsageRecord): Promise<void> {
    this.ledger.push(u);
    return Promise.resolve();
  }
}

/** A vendor endpoint that answers from a queue of drafts, and remembers the prompt it was sent. */
export class DraftAdapter implements ModelAdapterPort {
  readonly provider: string;
  readonly requests: GenerateRequest[] = [];
  constructor(
    readonly ledgerFamily: 'openai-gpt' | 'google-gemini',
    private readonly drafts: string[],
    private readonly tokens = { input: 3_200, output: 350 },
  ) {
    this.provider = `scripted-${ledgerFamily}`;
  }
  readonly piiApproved = true;
  generate(request: GenerateRequest): Promise<GenerateResponse> {
    this.requests.push(request);
    const reply = this.drafts.shift();
    if (reply === undefined) return Promise.resolve({ kind: 'ERROR', detail: 'no more scripted drafts' });
    return Promise.resolve({
      kind: 'OK',
      text: JSON.stringify({ reply, needs_human: false, wiki_contradiction: false }),
      inputTokens: this.tokens.input,
      outputTokens: this.tokens.output,
    });
  }
  embed(): Promise<never> {
    return Promise.reject(new Error('not scripted'));
  }
}

export interface PipelineRun {
  readonly text: string;
  readonly result: StoredReply['result'];
  /** Every prompt the primary endpoint was sent (first answer, then the repair). */
  readonly systems: readonly string[];
  readonly users: readonly string[];
  readonly costUsd: number;
  readonly reservedUsd: number;
  readonly hedgeCalls: number;
  readonly ledger: readonly UsageRecord[];
}

/** The EU rate-card prices of migration 0019. */
export const EU_PRICES = {
  primary: { inputUsdPer1M: 0.1, outputUsdPer1M: 0.4 },
  hedge: { inputUsdPer1M: 0.44, outputUsdPer1M: 1.76 },
} as const;

/**
 * The FULL counselor pipeline of one turn: the real service, the real shared validator, the real ModelRouter (hedged call, repair, call budget) and
 * the real fences; only the three vendor-facing things are scripted (the cards the Wiki returns, the account, the model's drafts).
 */
export async function runPipeline(args: {
  readonly cards: readonly CardView[];
  readonly question: string;
  /** What the primary endpoint writes: the first answer, then (if asked) the repair. */
  readonly drafts: readonly string[];
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
  readonly history?: ReadonlyArray<{ role: 'STUDENT' | 'AI' | 'STAFF'; text: string }>;
  /** The student's account as the read-only tools return it (default: no application). */
  readonly account?: AccountFacts;
}): Promise<PipelineRun> {
  const primary = new DraftAdapter('google-gemini', [...args.drafts]);
  const hedge = new DraftAdapter('openai-gpt', ['{"never":"called"}']);
  const economics = new MemoryEconomics();
  const router = new ModelRouter({ adapters: { 'google-gemini': primary, 'openai-gpt': hedge }, economics });
  const store = new MemoryCounselorStore();
  store.history = args.history ?? [];
  const facts: CounselorFactsPort = {
    accountFacts: () =>
      Promise.resolve(
        args.account ?? {
          overview: {
            status: 'ACTIVE_APPLICANT',
            citizenshipCountry: 'AZ',
            residenceCountry: 'AZ',
            language: 'en',
          },
          applications: [],
        },
      ),
    language: () => Promise.resolve('en'),
    programs: () => Promise.resolve([{ specId: 'spec-1', universityId: 'polimi', cityId: 'milan' }]),
  };
  const service = new CounselorService({
    store,
    facts,
    cards: { read: () => Promise.resolve(args.cards) },
    model: new RouterCounselorModel(router, EU_PRICES),
    gate: { isOpen: () => Promise.resolve(true), recordSpend: () => Promise.resolve() },
    hosts: {
      denyHosts: () => Promise.resolve(new Set(args.deny ?? [])),
      allowHosts: () =>
        Promise.resolve(
          new Set(args.allow ?? ['polimi.it', '*.polimi.it', 'prometheus.test', '*.prometheus.test']),
        ),
    },
    rateLimit: new MemoryRateLimiter(),
    incidents: new FakeIncidents(),
    log: () => undefined,
  });
  const out = await service.answerTurn({
    applicantId: APPLICANT,
    channel: 'WEB',
    inboundKey: 'web:in:eval',
    locale: 'en',
    scrubbedText: args.question,
  });
  if (out.kind !== 'REPLY') throw new Error(`expected a reply, got ${out.kind}`);
  const budget = economics.budgets.get(`counselor:${sha256Hex('web:in:eval').slice(0, 48)}`);
  return {
    text: out.text,
    result: out.result,
    systems: primary.requests.map((r) => r.system),
    users: primary.requests.map((r) => r.user),
    costUsd: economics.ledger.reduce((sum, l) => sum + l.estimatedCostUsd, 0),
    reservedUsd: budget?.reserved ?? 0,
    hedgeCalls: hedge.requests.length,
    ledger: economics.ledger,
  };
}
