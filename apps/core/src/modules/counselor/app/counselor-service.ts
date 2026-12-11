import { factsOfAmounts, mergeFacts, validateReply, type FactSet } from '@prometheus/claim-validator';
import { copyText } from '@prometheus/copy';
import { sha256Hex } from '@prometheus/kernel';
import type { RateLimitPort } from '@prometheus/infra-ports';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import { accountFactDates, renderAccountFacts } from '../domain/account-facts.js';
import { selectCardRefs } from '../domain/cards.js';
import { asksForHuman, RE_ASK_ESCALATION_REPEATS, repeatsOf } from '../domain/escalation.js';
import { COUNSELOR_LIMITS, microsOf } from '../domain/quota.js';
import { fitToCeiling, type CardView, type TurnInput } from '../domain/turn-input.js';
import type {
  AdmissionTicket,
  AllowHostsSource,
  ClaimResult,
  CounselorFactsPort,
  CounselorGlobalGate,
  CounselorEventsPort,
  CounselorModelPort,
  CounselorStore,
  GroundedSource,
  ModelOutcome,
  ReplyRecord,
  SliceCardPort,
  StoredReply,
  ThreadState,
  TurnRequest,
  TurnResult,
} from './ports.js';

const channelProp = (req: TurnRequest): string => req.channel.toLowerCase();

/** `Retry-After` of a web turn whose key is still being answered. */
const IN_FLIGHT_RETRY_SECONDS = 2;

/** The input ceilings of one leg (TC-19 F-12.3): the first call, and a repair (which carries a closed-code note on top). */
export const INPUT_CEILING_TOKENS = 3_200;

export interface CounselorServiceDeps {
  readonly store: CounselorStore;
  readonly facts: CounselorFactsPort;
  readonly cards: SliceCardPort;
  readonly model: CounselorModelPort;
  readonly gate: CounselorGlobalGate;
  readonly hosts: AllowHostsSource;
  readonly rateLimit: RateLimitPort;
  readonly incidents: IncidentSinkPort;
  /** Server-authoritative analytics events (enums only); absent = none are emitted. */
  readonly events?: CounselorEventsPort;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * One counselor turn (`RTE-counselor.answer`, TC-19 F-12 / F-13 / F-14). The model is an untrusted writer of a draft; everything that decides is
 * deterministic and runs in this order, so a student can spend neither money nor model calls the policy did not admit:
 *
 *   retry replay -> human takeover (0 calls) -> burst limit -> asks-for-a-person / re-ask loop (0 calls) -> global breaker (fallback, 0 calls)
 *   -> per-applicant quota admission (reserves the whole $0.003) -> read-only tools -> ONE hedged call -> shared claim validator
 *   -> at most ONE repair -> else the verbatim `msg.counselor_fallback`.
 *
 * Every text the student sees is either a validated model draft or a verbatim COPY-U1 string; nothing here invents wording.
 */
export class CounselorService {
  constructor(private readonly d: CounselorServiceDeps) {}

  /** A SERVER_AUTHORITATIVE event of this turn; the request's Global Privacy Control signal travels with it (the telemetry engine honours it). */
  private emitEvent(
    req: TurnRequest,
    name: Parameters<CounselorEventsPort['emit']>[1],
    props: Readonly<Record<string, string>>,
  ): void {
    this.d.events?.emit(req.applicantId, name, props, {
      globalPrivacyControl: req.globalPrivacyControl === true,
    });
  }

  async answerTurn(req: TurnRequest): Promise<TurnResult> {
    const state = await this.d.store.readState(req.applicantId, req.inboundKey);
    if (state.answered !== null) return this.reply(req, state, state.answered, false);

    if (state.takeoverActive) {
      if (req.channel === 'WEB')
        await this.d.store.recordInbound({
          applicantId: req.applicantId,
          inboundKey: req.inboundKey,
          scrubbedText: req.scrubbedText,
        });
      this.d.log({ event: 'COUNSELOR_TAKEOVER_SHORT_CIRCUIT', calls: 0 });
      this.emitEvent(req, 'counselor_short_circuit', {
        reason: 'human_takeover',
        channel: channelProp(req),
      });
      return { kind: 'TAKEOVER' };
    }

    const burst = await this.d.rateLimit.hit(
      `counselor:burst:${req.applicantId}`,
      COUNSELOR_LIMITS.burstPerMinute,
      60,
    );
    if (!burst.allowed) {
      this.emitEvent(req, 'counselor_throttled', {
        reason: 'burst',
        channel: channelProp(req),
      });
      return { kind: 'THROTTLED', reason: 'BURST', retryAfterSeconds: burst.retryAfterSeconds };
    }

    // a person is asked for, or the same question comes back a third time: a human looks, no model is spent
    const wantsHuman = asksForHuman(req.scrubbedText);
    const reAsked = repeatsOf(req.scrubbedText, state.recentStudentTexts) >= RE_ASK_ESCALATION_REPEATS;
    if (wantsHuman || reAsked) {
      await this.openEscalation(req.applicantId, wantsHuman ? 'HUMAN_HELP' : 'RE_ASK');
      return this.finish(req, state, [], { text: this.staticFallback(req), result: 'HUMAN_ESCALATED' });
    }

    if (!(await this.d.gate.isOpen())) {
      this.d.log({ event: 'COUNSELOR_GLOBAL_BREAKER_FALLBACK', calls: 0 });
      return this.finish(req, state, [], { text: this.staticFallback(req), result: 'FALLBACK_SAFE' });
    }

    // a web turn claims its own key in the same transaction as its quota reservation: a concurrent retry never reaches the model twice
    const admission = await this.d.store.admit(
      req.applicantId,
      req.channel === 'WEB' ? { inboundKey: req.inboundKey, scrubbedText: req.scrubbedText } : undefined,
    );
    if (admission.kind === 'REPLAY') return this.reply(req, state, admission.reply, false);
    if (admission.kind === 'IN_FLIGHT')
      return { kind: 'IN_FLIGHT', retryAfterSeconds: IN_FLIGHT_RETRY_SECONDS };
    if (admission.kind === 'DENIED') {
      if (admission.reason === 'PAID_SEASON_CAP') {
        await this.d.incidents.raise({
          priority: 'P2',
          category: 'COUNSELOR_SEASON_CAP_REACHED',
          dedupeKey: incidentKey('counselor-season-cap', req.applicantId),
          applicantId: req.applicantId,
          summary: { limitUsd: 1 },
        });
        return this.finish(req, state, [], { text: this.staticFallback(req), result: 'FALLBACK_SAFE' });
      }
      this.emitEvent(req, 'counselor_throttled', {
        reason: admission.reason.toLowerCase(),
        channel: channelProp(req),
      });
      return { kind: 'THROTTLED', reason: admission.reason, retryAfterSeconds: secondsUntilNextUtcDay() };
    }
    return this.admitted(req, state, admission.ticket);
  }

  private async admitted(req: TurnRequest, state: ThreadState, ticket: AdmissionTicket): Promise<TurnResult> {
    let measuredUsd = 0;
    try {
      // an opaque key: no applicant id reaches the economics ledger (the inbound key of a web turn carries it, its hash does not)
      const callKey = `counselor:${sha256Hex(req.inboundKey).slice(0, 48)}`;
      // the read-only tools: the applicant comes from the principal, nothing is chosen by a model
      const [account, programs] = await Promise.all([
        this.d.facts.accountFacts(req.applicantId),
        this.d.facts.programs(req.applicantId),
      ]);
      const cards = await this.d.cards.read(selectCardRefs(programs, req.scrubbedText));
      const fitted = fitToCeiling(
        {
          language: req.locale,
          factsJson: renderAccountFacts(account),
          cards,
          history: state.history,
          question: req.scrubbedText,
        },
        INPUT_CEILING_TOKENS,
        (candidate) => this.d.model.sizeOf(candidate),
      );
      if (fitted === undefined) {
        this.d.log({ event: 'COUNSELOR_INPUT_TOO_LARGE', severity: 'P2' });
        return this.finish(req, state, [], { text: this.staticFallback(req), result: 'FALLBACK_SAFE' });
      }

      // what the reply may state: the typed facts of the cards' source nodes and the account's own dates; never numbers read out of card text
      const facts: FactSet = mergeFacts(
        ...fitted.cards.map((c) => factsOfAmounts(c.facts.amounts, c.facts.dates)),
        factsOfAmounts([], accountFactDates(account)),
      );
      const allowHosts = await this.d.hosts.allowHosts();
      const grounded: GroundedSource[] = fitted.cards.map((c) => ({
        kind: c.kind,
        nodeId: c.nodeId,
        version: c.version,
      }));

      let outcome = await this.d.model.answer({ callKey, input: fitted });
      measuredUsd += outcome.costUsd;
      let result: ClaimResult = 'PASSED';
      // the deactivated hosts are read right before EACH judgement, never cached: a host switched off between the model call and the repair is refused
      let verdict = judge(outcome, facts, { allowHosts, denyHosts: await this.d.hosts.denyHosts() });
      if (!verdict.ok && verdict.repairable) {
        // ONE repair, on the primary model, only if the call budget still holds it (the router refuses it otherwise)
        outcome = await this.d.model.repair({ callKey, input: fitted, codes: verdict.codes });
        measuredUsd += outcome.costUsd;
        verdict = judge(outcome, facts, { allowHosts, denyHosts: await this.d.hosts.denyHosts() });
        result = 'REPAIRED';
      }
      if (!verdict.ok || !outcome.ok) {
        this.countFallback(verdict.ok ? ['NO_ANSWER'] : verdict.codes, fitted.cards);
        return this.finish(req, state, grounded, { text: this.staticFallback(req), result: 'FALLBACK_SAFE' });
      }

      const answer = outcome.answer;
      if (answer.wiki_contradiction) await this.openWikiReport(fitted.cards);
      if (answer.needs_human) await this.openEscalation(req.applicantId, 'MODEL_FLAG');
      return this.finish(req, state, grounded, { text: answer.reply, result }, outcome.served);
    } finally {
      // the whole budget was reserved at admission: settle it with what was measured, even when the turn failed half way
      const micros = microsOf(measuredUsd);
      await this.d.store.settle(ticket, micros);
      await this.d.gate.recordSpend(micros).catch(() => {
        this.d.log({ event: 'COUNSELOR_SPEND_COUNTER_FAILED', severity: 'P3' });
      });
    }
  }

  /**
   * The availability signal of typed-column facts (architect ruling 1, condition i): one counter per (finding code, card kind) of a turn that ended
   * in the static fallback, so T8 can measure how often the strict gate costs a real answer. Closed codes and card kinds only, never text.
   */
  private countFallback(codes: readonly string[], cards: readonly CardView[]): void {
    const kinds = cards.length === 0 ? ['none'] : [...new Set(cards.map((c) => c.kind))].sort();
    for (const code of codes)
      for (const cardKind of kinds)
        this.d.log({
          event: 'COUNSELOR_FALLBACK',
          metric: 'counter',
          value: 1,
          severity: 'P3',
          code,
          card_kind: cardKind,
        });
  }

  private staticFallback(req: TurnRequest): string {
    return copyText(req.locale, 'msg.counselor_fallback');
  }

  private async finish(
    req: TurnRequest,
    state: ThreadState,
    grounded: readonly GroundedSource[],
    draft: { readonly text: string; readonly result: ClaimResult },
    served?: ReplyRecord['modelServed'],
  ): Promise<TurnResult> {
    if (req.channel === 'WEB')
      await this.d.store.recordInbound({
        applicantId: req.applicantId,
        inboundKey: req.inboundKey,
        scrubbedText: req.scrubbedText,
      });
    const stored = await this.d.store.recordReply({
      applicantId: req.applicantId,
      channel: req.channel,
      inboundKey: req.inboundKey,
      text: draft.text,
      result: draft.result,
      modelServed: served ?? null,
      grounded,
    });
    this.emitEvent(req, 'counselor_turn', {
      result: stored.result.toLowerCase(),
      channel: channelProp(req),
    });
    return this.reply(req, state, stored, true);
  }

  private async reply(
    req: TurnRequest,
    state: ThreadState,
    stored: StoredReply,
    fresh: boolean,
  ): Promise<TurnResult> {
    // the AI disclosure of the web channel rides the first reply (Telegram sends it when the chat is linked)
    const showDisclosure = req.channel === 'WEB' && !state.disclosureShown;
    if (showDisclosure && fresh) await this.d.store.markDisclosureShown(req.applicantId);
    return {
      kind: 'REPLY',
      text: stored.text,
      result: stored.result,
      isAiGenerated: stored.isAiGenerated,
      messageId: stored.messageId ?? null,
      disclosure: showDisclosure ? copyText(req.locale, 'msg.counselor_ai_disclosure') : null,
    };
  }

  private async openEscalation(
    applicantId: string,
    reason: 'HUMAN_HELP' | 'RE_ASK' | 'MODEL_FLAG',
  ): Promise<void> {
    await this.d.incidents.raise({
      priority: 'P1',
      category: 'COUNSELOR_ESCALATION',
      dedupeKey: incidentKey('counselor-escalation', applicantId),
      applicantId,
      summary: { reason },
    });
  }

  /** A contradiction between cards is a Wiki problem, not a student's: one ticket per node pair, no student id. */
  private async openWikiReport(cards: readonly CardView[]): Promise<void> {
    const nodeIds = [...new Set(cards.map((c) => `${c.kind}:${c.nodeId}`))].sort().slice(0, 5);
    await this.d.incidents.raise({
      priority: 'P1',
      category: 'COUNSELOR_WIKI_REPORT',
      dedupeKey: incidentKey('counselor-wiki-report', sha256Hex(nodeIds.join('|')).slice(0, 32)),
      summary: { nodeIds },
    });
  }
}

type Judged =
  { readonly ok: true } | { readonly ok: false; readonly repairable: boolean; readonly codes: string[] };

/** The shared validator over a model draft; a missing draft (every leg failed) is not repairable by asking again. */
function judge(
  outcome: ModelOutcome,
  facts: FactSet,
  hosts: { readonly allowHosts: ReadonlySet<string>; readonly denyHosts: ReadonlySet<string> },
): Judged {
  if (!outcome.ok) return { ok: false, repairable: false, codes: ['NO_ANSWER'] };
  const verdict = validateReply(outcome.answer.reply, { facts, ...hosts, mode: 'COUNSELOR' });
  if (verdict.ok) return { ok: true };
  return {
    ok: false,
    repairable: verdict.repairable,
    codes: [...new Set(verdict.findings.map((f) => f.kind))],
  };
}

function secondsUntilNextUtcDay(now = new Date()): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export type { TurnInput };
