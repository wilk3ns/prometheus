import { describe, expect, it } from 'vitest';
import { copyText } from '@prometheus/copy';
import { APPLICANT, rig, said, turn } from './support/counselor-fakes.js';

const FALLBACK_EN = copyText('en', 'msg.counselor_fallback');

/**
 * [T6-M-B1][TC-19 F-12, F-13, F-14][guardrails: FIN-02 $0.003/turn, claim validator, human takeover] one counselor turn on in-memory ports: the order of the
 * deterministic gates, and what the student can and cannot be shown.
 */
describe('[T6-M-B1] a grounded answer', () => {
  it('a reply that states only grounded facts is shown as PASSED, stored with its sources, the disclosure rides the first web reply', async () => {
    const r = rig([
      said(
        'You need a passport copy, your diploma and an English certificate. Applications close on 15 July.',
      ),
    ]);
    const out = await r.service.answerTurn(turn('What documents do I need?'));
    expect(out).toMatchObject({ kind: 'REPLY', result: 'PASSED', isAiGenerated: true });
    expect(out.kind === 'REPLY' && out.disclosure).toBe(copyText('en', 'msg.counselor_ai_disclosure'));
    expect(r.model.calls.map((c) => c.kind)).toEqual(['answer']);
    const stored = r.store.replies.get('out:web:in:1');
    expect(stored?.grounded).toEqual([{ kind: 'docs', nodeId: 'spec-1', version: 3 }]);
    expect(r.store.inbound).toEqual([{ key: 'web:in:1', text: 'What documents do I need?' }]);
  });

  it('the disclosure is shown once: a second reply on a thread that showed it carries none', async () => {
    const r = rig([said('Fine.'), said('Fine again.')]);
    await r.service.answerTurn(turn('What documents do I need?', 'web:in:1'));
    const second = await r.service.answerTurn(turn('And the English certificate?', 'web:in:2'));
    expect(second.kind === 'REPLY' && second.disclosure).toBeNull();
  });

  it('Telegram never carries the disclosure in a reply (it is sent when the chat is linked) and its inbound is not stored twice', async () => {
    const r = rig([said('Fine.')]);
    const out = await r.service.answerTurn(turn('documents?', 'tg:in:7', 'TELEGRAM'));
    expect(out.kind === 'REPLY' && out.disclosure).toBeNull();
    expect(r.store.inbound).toEqual([]);
  });

  it('a retry of the same inbound key returns the stored reply with 0 model calls and 0 new quota', async () => {
    const r = rig([said('First answer.')]);
    await r.service.answerTurn(turn('documents?', 'web:in:9'));
    const again = await r.service.answerTurn(turn('documents?', 'web:in:9'));
    expect(again).toMatchObject({ kind: 'REPLY', text: 'First answer.' });
    expect(r.model.calls).toHaveLength(1);
    expect(r.store.admits).toBe(1);
  });

  it('the measured spend settles the reservation and feeds the daily counter; an answer never costs the student more than the turn budget', async () => {
    const r = rig([said('Fine.', {}, 0.0012)]);
    await r.service.answerTurn(turn('documents?'));
    expect(r.store.settled).toEqual([1_200]);
    expect(r.gate.spent).toEqual([1_200]);
    expect(r.store.spentAndReserved).toBe(1_200);
  });
});

describe('[T6-M-B1][F-13] the shared claim validator on the reply', () => {
  const leaks: Array<[string, string]> = [
    ['a phishing link', 'Pay the fee at https://pay-polimi.example.com now.'],
    ['an invented fee', 'The application fee is €10.'],
    ['an invented deadline', 'Applications close on 3 June.'],
    ['a guarantee', 'We guarantee your admission.'],
    ['a credential request', 'Please send me your password.'],
  ];

  it.each(leaks)('%s is repaired once; a clean repair is shown as REPAIRED', async (_name, leak) => {
    const r = rig([said(leak), said('You need a passport copy and your diploma.')]);
    const out = await r.service.answerTurn(turn('documents?'));
    expect(out).toMatchObject({
      kind: 'REPLY',
      result: 'REPAIRED',
      text: 'You need a passport copy and your diploma.',
    });
    expect(r.model.calls.map((c) => c.kind)).toEqual(['answer', 'repair']);
    expect(r.model.calls[1]?.codes?.length).toBeGreaterThan(0);
  });

  it.each(leaks)(
    '%s that comes back after the repair is NEVER shown: the verbatim static fallback is',
    async (_name, leak) => {
      const r = rig([said(leak), said(leak)]);
      const out = await r.service.answerTurn(turn('documents?'));
      expect(out).toMatchObject({
        kind: 'REPLY',
        result: 'FALLBACK_SAFE',
        text: FALLBACK_EN,
        isAiGenerated: false,
      });
      expect(r.model.calls).toHaveLength(2); // at most ONE repair
      expect(JSON.stringify([...r.store.replies.values()])).not.toContain(leak);
    },
  );

  it('CONTROL: the grounded numbers and dates pass (fee 75 from the card, 15 July from the card, the card link)', async () => {
    const r = rig([
      said('The application fee is 75 EUR and applications close on 15 July. See https://www.polimi.it/en.'),
    ]);
    expect(await r.service.answerTurn(turn('fee and deadline?'))).toMatchObject({ result: 'PASSED' });
  });

  it('a draft that cannot be produced at all (every leg failed or the budget refused) is the static fallback, not an error', async () => {
    const r = rig([{ ok: false, costUsd: 0.0003 }]);
    expect(await r.service.answerTurn(turn('documents?'))).toMatchObject({
      result: 'FALLBACK_SAFE',
      text: FALLBACK_EN,
    });
    expect(r.model.calls).toHaveLength(1); // nothing to repair
    expect(r.store.settled).toEqual([300]);
  });

  it('the static fallback is the verbatim COPY-U1 text of the student locale (az / ru / en)', async () => {
    for (const locale of ['az', 'ru', 'en'] as const) {
      const r = rig([{ ok: false, costUsd: 0 }]);
      const out = await r.service.answerTurn(turn('documents?', 'web:in:1', 'WEB', locale));
      expect(out.kind === 'REPLY' && out.text).toBe(copyText(locale, 'msg.counselor_fallback'));
    }
  });
});

describe('[T6-M-B1][ENG-T6 5.1] human takeover short-circuits the model', () => {
  it('with takeover active: 0 model calls, 0 card reads, 0 quota, no reply; the web message is stored for the human', async () => {
    const r = rig([said('never')]);
    r.store.takeover = true;
    expect(await r.service.answerTurn(turn('hello?'))).toEqual({ kind: 'TAKEOVER' });
    expect(r.model.calls).toHaveLength(0);
    expect(r.cardReads).toHaveLength(0);
    expect(r.store.admits).toBe(0);
    expect(r.store.inbound).toHaveLength(1);
  });

  it('CONTROL: the same turn without takeover calls the model', async () => {
    const r = rig([said('Fine.')]);
    await r.service.answerTurn(turn('hello?'));
    expect(r.model.calls).toHaveLength(1);
  });
});

describe('[T6-M-B1][F-14] limits', () => {
  it('7 turns in a minute: the 7th is throttled with 0 calls (6/min burst)', async () => {
    const r = rig(Array.from({ length: 7 }, () => said('Fine.')));
    for (let i = 1; i <= 6; i += 1)
      expect((await r.service.answerTurn(turn(`q${i} unique`, `web:in:${i}`))).kind).toBe('REPLY');
    expect(await r.service.answerTurn(turn('q7 unique', 'web:in:7'))).toMatchObject({
      kind: 'THROTTLED',
      reason: 'BURST',
    });
    expect(r.model.calls).toHaveLength(6);
  });

  it('the daily turn cap and the pre-pay lifetime cap throttle with 0 calls', async () => {
    const daily = rig([said('x')]);
    daily.store.dailyTurns = 60;
    expect(await daily.service.answerTurn(turn('documents?'))).toMatchObject({
      kind: 'THROTTLED',
      reason: 'DAILY_TURN_CAP',
    });
    const prepay = rig([said('x')]);
    prepay.store.phase = 'PREPAY';
    prepay.store.spentAndReserved = 148_000;
    expect(await prepay.service.answerTurn(turn('documents?'))).toMatchObject({
      kind: 'THROTTLED',
      reason: 'PREPAY_LIFETIME_CAP',
    });
    expect(daily.model.calls.length + prepay.model.calls.length).toBe(0);
  });

  it('a paid student at the $1.00 season cap: P2 COUNSELOR_SEASON_CAP_REACHED, the static fallback, 0 calls', async () => {
    const r = rig([said('x')]);
    r.store.spentAndReserved = 998_000;
    const out = await r.service.answerTurn(turn('documents?'));
    expect(out).toMatchObject({ kind: 'REPLY', result: 'FALLBACK_SAFE', text: FALLBACK_EN });
    expect(r.incidents.raised).toMatchObject([
      { priority: 'P2', category: 'COUNSELOR_SEASON_CAP_REACHED', applicantId: APPLICANT },
    ]);
    expect(r.model.calls).toHaveLength(0);
  });

  it('the global daily breaker (Red) answers the static fallback with 0 calls and 0 quota', async () => {
    const r = rig([said('x')]);
    r.gate.open = false;
    expect(await r.service.answerTurn(turn('documents?'))).toMatchObject({
      result: 'FALLBACK_SAFE',
      text: FALLBACK_EN,
    });
    expect(r.model.calls).toHaveLength(0);
    expect(r.store.admits).toBe(0);
  });
});

describe('[T6-M-B1][ENG-T6 5.1] escalations', () => {
  it.each(['I want to speak to a human', 'позовите оператора', 'Mənə operator lazımdır'])(
    'asking for a person (%s) opens a P1 COUNSELOR_ESCALATION and answers the static fallback with 0 model calls',
    async (text) => {
      const r = rig([said('x')]);
      const out = await r.service.answerTurn(turn(text));
      expect(out).toMatchObject({ kind: 'REPLY', result: 'HUMAN_ESCALATED' });
      expect(r.incidents.raised).toMatchObject([
        { priority: 'P1', category: 'COUNSELOR_ESCALATION', summary: { reason: 'HUMAN_HELP' } },
      ]);
      expect(r.model.calls).toHaveLength(0);
    },
  );

  it('the third ask of the same question is a RE_ASK escalation (CONTROL: the second is still answered)', async () => {
    const r = rig([said('Answer 1.'), said('Answer 2.')]);
    r.store.recent = ['What documents do I need?'];
    expect(await r.service.answerTurn(turn('What documents do I need?', 'web:in:2'))).toMatchObject({
      result: 'PASSED',
    });
    r.store.recent = ['What documents do I need?', 'What documents do I need?'];
    const third = await r.service.answerTurn(turn('what documents do I need', 'web:in:3'));
    expect(third).toMatchObject({ result: 'HUMAN_ESCALATED' });
    expect(r.incidents.raised.at(-1)).toMatchObject({ summary: { reason: 'RE_ASK' } });
    expect(r.model.calls).toHaveLength(1);
  });

  it('a model that says it needs a person still shows its validated reply and opens the ticket; a contradiction opens a Wiki report with node ids only', async () => {
    const r = rig([
      said('I could not find that in the verified rules.', { needs_human: true, wiki_contradiction: true }),
    ]);
    const out = await r.service.answerTurn(turn('something obscure'));
    expect(out).toMatchObject({ result: 'PASSED', text: 'I could not find that in the verified rules.' });
    expect(r.incidents.raised.map((i) => i.category).sort()).toEqual([
      'COUNSELOR_ESCALATION',
      'COUNSELOR_WIKI_REPORT',
    ]);
    const wiki = r.incidents.raised.find((i) => i.category === 'COUNSELOR_WIKI_REPORT');
    expect(wiki).toMatchObject({ summary: { nodeIds: ['docs:spec-1'] } });
    expect(wiki).not.toHaveProperty('applicantId');
  });
});

describe('[T6-M-B1][F-12.3] the input the model gets', () => {
  it('the cards, the facts and the history are trimmed to the ceiling, oldest history first; the question always stays', async () => {
    const r = rig([said('Fine.')]);
    r.store.history = Array.from({ length: 10 }, (_v, i) => ({
      role: 'STUDENT' as const,
      text: `earlier message number ${i}`,
    }));
    await r.service.answerTurn(turn('documents?'));
    const sent = r.model.calls[0]?.input;
    expect(sent?.history.length).toBeLessThanOrEqual(10);
    expect(sent?.question).toBe('documents?');
    expect(sent?.factsJson).toContain('"program":"polimi-cs"');
    expect(sent?.factsJson).not.toContain(APPLICANT);
  });

  it('a question that cannot fit even alone is the static fallback with 0 calls', async () => {
    const r = rig([said('x')], { sizeOf: () => 99_999 });
    expect(await r.service.answerTurn(turn('documents?'))).toMatchObject({
      result: 'FALLBACK_SAFE',
      text: FALLBACK_EN,
    });
    expect(r.model.calls).toHaveLength(0);
  });
});

/**
 * [T6-M-B1-C1][architect M-1 / TQ4][reviewer L-5] the web turn claims its own Idempotency-Key inside the admission transaction; the call key
 * that reaches the economics ledger carries no applicant id.
 */
describe('[T6-M-B1-C1][TQ4] claim at admission', () => {
  it('a web turn hands its inbound key and text to admission; a Telegram turn hands none (its update id is the dedupe)', async () => {
    const r = rig([said('Fine.'), said('Fine.')]);
    await r.service.answerTurn(turn('documents?', 'web:in:u:1'));
    await r.service.answerTurn(turn('documents?', 'tg:in:5', 'TELEGRAM'));
    expect(r.store.claims).toEqual([{ inboundKey: 'web:in:u:1', scrubbedText: 'documents?' }, undefined]);
  });

  it('IN_FLIGHT: the same key is being answered elsewhere: no model call, no reply, a Retry-After', async () => {
    const r = rig([said('never used')]);
    r.store.forcedAdmission = { kind: 'IN_FLIGHT' };
    const out = await r.service.answerTurn(turn('documents?', 'web:in:u:2'));
    expect(out).toEqual({ kind: 'IN_FLIGHT', retryAfterSeconds: 2 });
    expect(r.model.calls).toHaveLength(0);
    expect(r.store.settled).toEqual([]);
  });

  it('REPLAY: the key was answered between the first read and the claim: that reply, 0 model calls', async () => {
    const r = rig([said('never used')]);
    r.store.forcedAdmission = {
      kind: 'REPLAY',
      reply: { text: 'The first answer.', result: 'PASSED', isAiGenerated: true },
    };
    const out = await r.service.answerTurn(turn('documents?', 'web:in:u:3'));
    expect(out).toMatchObject({ kind: 'REPLY', text: 'The first answer.', result: 'PASSED' });
    expect(r.model.calls).toHaveLength(0);
  });

  it('[L-5] the model call key is an opaque hash of the inbound key: no applicant id, no inbound key', async () => {
    const r = rig([said('Fine.')]);
    await r.service.answerTurn(turn('documents?', 'web:in:the-applicant:7'));
    const key = r.model.calls[0]?.callKey ?? '';
    expect(key).toMatch(/^counselor:[0-9a-f]{48}$/);
    expect(key).not.toContain('the-applicant');
  });
});

describe('[T6-M-B1-C1][architect ruling 1 (i)] the fallback is counted by finding code and card kind', () => {
  it('a turn that ends in the static fallback emits COUNSELOR_FALLBACK{code, card_kind} once per code and kind, closed values only', async () => {
    const r = rig([
      said('The fee is 10 EUR at https://evil.example.com'),
      said('Still 10 EUR, see evil.example.com'),
    ]);
    const out = await r.service.answerTurn(turn('how much?'));
    expect(out).toMatchObject({ kind: 'REPLY', result: 'FALLBACK_SAFE' });
    const counters = r.logs.filter((l) => l['event'] === 'COUNSELOR_FALLBACK');
    expect(counters.length).toBeGreaterThan(0);
    for (const c of counters) {
      expect(c).toMatchObject({ metric: 'counter', value: 1, card_kind: 'docs' });
      expect(typeof c['code']).toBe('string');
    }
    expect(JSON.stringify(counters)).not.toContain('evil.example');
    expect(new Set(counters.map((c) => c['code'])).size).toBe(counters.length);
  });

  it('CONTROL: a passed turn emits no fallback counter', async () => {
    const r = rig([said('Your checklist is on the portal.')]);
    await r.service.answerTurn(turn('what next?'));
    expect(r.logs.filter((l) => l['event'] === 'COUNSELOR_FALLBACK')).toEqual([]);
  });
});
