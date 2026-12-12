import { MemoryRateLimiter } from '@prometheus/infra-adapters/local';
import type { CounselorAnswer } from '@prometheus/contracts';
import type { Incident, IncidentSinkPort } from '../../src/modules/ops/index.js';
import {
  CounselorService,
  admitTurn,
  type AdmissionOutcome,
  type AdmissionTicket,
  type CardView,
  type InboundClaim,
  type CounselorFactsPort,
  type CounselorGlobalGate,
  type CounselorModelPort,
  type CounselorStore,
  type ModelOutcome,
  type SliceCardPort,
  type StoredReply,
  type ThreadState,
  type TurnInput,
} from '../../src/modules/counselor/index.js';

export const APPLICANT = '0190a1b2-0000-7000-8000-0000000000c1';

export const CARD_DOCS: CardView = {
  kind: 'docs',
  nodeId: 'spec-1',
  version: 3,
  text: 'PoliMi MSc Computer Science 2027-FALL. Documents: passport copy, bachelor diploma, English certificate (IELTS 6.5). Application closes 15 July 2027. Application fee 75 EUR. Official site: https://www.polimi.it/en.',
  // the typed columns of the spec node: the fee in EUR and the application window
  facts: { amounts: ['75', '3943'], dates: ['2027-07-15'] },
};

export class MemoryCounselorStore implements CounselorStore {
  inbound: Array<{ key: string; text: string }> = [];
  replies = new Map<string, StoredReply & { grounded: unknown; modelServed: unknown }>();
  takeover = false;
  disclosureShown = false;
  history: ThreadState['history'] = [];
  recent: string[] = [];
  phase: 'PREPAY' | 'PAID' = 'PAID';
  dailyTurns = 0;
  spentAndReserved = 0;
  settled: number[] = [];
  admits = 0;
  /** The claims `admit` was given (`undefined` for a Telegram turn), and an outcome to force (a concurrent duplicate of the same key). */
  claims: Array<InboundClaim | undefined> = [];
  forcedAdmission: AdmissionOutcome | undefined;

  readState(_a: string, key: string): Promise<ThreadState> {
    const answered = this.replies.get(`out:${key}`);
    return Promise.resolve({
      answered:
        answered === undefined
          ? null
          : { text: answered.text, result: answered.result, isAiGenerated: answered.isAiGenerated },
      takeoverActive: this.takeover,
      disclosureShown: this.disclosureShown,
      history: this.history,
      recentStudentTexts: this.recent,
    });
  }
  recordInbound(args: { inboundKey: string; scrubbedText: string }): Promise<void> {
    this.inbound.push({ key: args.inboundKey, text: args.scrubbedText });
    return Promise.resolve();
  }
  admit(applicantId: string, claim?: InboundClaim): Promise<AdmissionOutcome> {
    this.admits += 1;
    this.claims.push(claim);
    if (this.forcedAdmission !== undefined) return Promise.resolve(this.forcedAdmission);
    const decision = admitTurn({
      phase: this.phase,
      dailyTurns: this.dailyTurns,
      spentAndReservedMicros: this.spentAndReserved,
    });
    if (decision.kind === 'DENIED') return Promise.resolve(decision);
    this.dailyTurns += 1;
    this.spentAndReserved += 3_000;
    const ticket: AdmissionTicket = {
      applicantId,
      dayUtc: '2027-01-01',
      phase: this.phase,
      seasonCode: this.phase === 'PAID' ? '2027-FALL' : null,
    };
    return Promise.resolve({ kind: 'ADMITTED', ticket });
  }
  settle(_t: AdmissionTicket, micros: number): Promise<void> {
    this.settled.push(micros);
    this.spentAndReserved += micros - 3_000;
    return Promise.resolve();
  }
  recordReply(r: Parameters<CounselorStore['recordReply']>[0]): Promise<StoredReply> {
    const key = `out:${r.inboundKey}`;
    const existing = this.replies.get(key);
    if (existing !== undefined) return Promise.resolve(existing);
    const stored = {
      text: r.text,
      result: r.result,
      isAiGenerated: r.modelServed !== null,
      grounded: r.grounded,
      modelServed: r.modelServed,
    };
    this.replies.set(key, stored);
    return Promise.resolve(stored);
  }
  markDisclosureShown(): Promise<void> {
    this.disclosureShown = true;
    return Promise.resolve();
  }
}

export class ScriptedModel implements CounselorModelPort {
  calls: Array<{ kind: 'answer' | 'repair'; callKey: string; input: TurnInput; codes?: readonly string[] }> =
    [];
  constructor(
    private readonly answers: Array<ModelOutcome | (() => ModelOutcome)>,
    private readonly size: (i: TurnInput) => number = (i) =>
      i.cards.length * 100 + i.history.length * 50 + 200,
  ) {}
  private next(): ModelOutcome {
    const a = this.answers.shift();
    if (a === undefined) return { ok: false, costUsd: 0 };
    return typeof a === 'function' ? a() : a;
  }
  answer(t: { callKey: string; input: TurnInput }): Promise<ModelOutcome> {
    this.calls.push({ kind: 'answer', callKey: t.callKey, input: t.input });
    return Promise.resolve(this.next());
  }
  repair(t: { callKey: string; input: TurnInput; codes: readonly string[] }): Promise<ModelOutcome> {
    this.calls.push({ kind: 'repair', callKey: t.callKey, input: t.input, codes: t.codes });
    return Promise.resolve(this.next());
  }
  sizeOf(input: TurnInput): number {
    return this.size(input);
  }
}

export const said = (reply: string, over: Partial<CounselorAnswer> = {}, costUsd = 0.0004): ModelOutcome => ({
  ok: true,
  answer: { reply, needs_human: false, wiki_contradiction: false, ...over },
  served: { provider: 'scripted', model: 'gemini-2.5-flash-lite', promptVersion: '1.0.0' },
  costUsd,
});

export class FakeIncidents implements IncidentSinkPort {
  raised: Incident[] = [];
  raise(i: Incident): Promise<void> {
    this.raised.push(i);
    return Promise.resolve();
  }
  raiseIn(): Promise<void> {
    return Promise.resolve();
  }
  resolveIn(): Promise<number> {
    return Promise.resolve(0);
  }
  resolve(): Promise<number> {
    return Promise.resolve(0);
  }
}

export interface Rig {
  readonly service: CounselorService;
  readonly store: MemoryCounselorStore;
  readonly model: ScriptedModel;
  readonly incidents: FakeIncidents;
  readonly gate: { open: boolean; spent: number[] };
  readonly cardReads: number[];
  readonly logs: Array<Record<string, unknown>>;
}

export function rig(
  answers: ConstructorParameters<typeof ScriptedModel>[0],
  options: {
    cards?: readonly CardView[];
    allow?: string[];
    deny?: string[];
    sizeOf?: (input: TurnInput) => number;
  } = {},
): Rig {
  const store = new MemoryCounselorStore();
  const model = new ScriptedModel(answers, options.sizeOf);
  const incidents = new FakeIncidents();
  const gate = { open: true, spent: [] as number[] };
  const cardReads: number[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const facts: CounselorFactsPort = {
    accountFacts: () =>
      Promise.resolve({
        overview: {
          status: 'ACTIVE_APPLICANT',
          citizenshipCountry: 'AZ',
          residenceCountry: 'AZ',
          language: 'en',
        },
        applications: [
          {
            programId: 'polimi-cs',
            admissionSeason: '2027-FALL',
            status: 'COLLECTING_DOCS',
            officialDeadlineDate: '2027-07-15',
            checklist: [],
          },
        ],
      }),
    language: () => Promise.resolve('en'),
    programs: () => Promise.resolve([{ specId: 'spec-1', universityId: 'polimi', cityId: 'milan' }]),
  };
  const cards: SliceCardPort = {
    read: (refs) => {
      cardReads.push(refs.length);
      return Promise.resolve(options.cards ?? [CARD_DOCS]);
    },
  };
  const g: CounselorGlobalGate = {
    isOpen: () => Promise.resolve(gate.open),
    recordSpend: (m) => {
      gate.spent.push(m);
      return Promise.resolve();
    },
  };
  const service = new CounselorService({
    store,
    facts,
    cards,
    model,
    gate: g,
    hosts: {
      denyHosts: () => Promise.resolve(new Set(options.deny ?? [])),
      allowHosts: () =>
        Promise.resolve(
          new Set(options.allow ?? ['polimi.it', '*.polimi.it', 'prometheus.test', '*.prometheus.test']),
        ),
    },
    rateLimit: new MemoryRateLimiter(),
    incidents,
    log: (event) => {
      logs.push(event);
    },
  });
  return { service, store, model, incidents, gate, cardReads, logs };
}

export const turn = (
  text: string,
  key = 'web:in:1',
  channel: 'WEB' | 'TELEGRAM' = 'WEB',
  locale: 'az' | 'ru' | 'en' = 'en',
) => ({
  applicantId: APPLICANT,
  channel,
  inboundKey: key,
  locale,
  scrubbedText: text,
});
