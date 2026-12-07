import { describe, expect, it, vi } from 'vitest';
import type { ApiError, EssayComment, EssayReviewView } from '@prometheus/contracts';
import { EssayService, type EssayStore, type EssaySubject } from '../src/modules/vault/app/essay-service.js';
import { MAX_DROPPED_SHARE, validateEssayReview } from '../src/modules/vault/domain/essay-validators.js';

/**
 * [T5-M-C][gate 7][GR-AI-034] the deterministic validators of an essay review and the service around them. Each rule has a
 * paired control (the same comment without the defect passes).
 */
const DRAFT =
  'I grew up in Baku and I have always loved building small machines. In 2023 I won a regional robotics contest with my team. I want to study mechatronics at Warsaw University of Technology because the programme links control theory with practice.';
const FACTS = JSON.stringify({
  university: 'Warsaw University of Technology',
  programme: 'Mechatronics',
  degree_level: 'BACHELOR',
});
const NEEDLE = 'In 2023 I won a regional robotics contest';
const comment = (text: string, over: Partial<EssayComment> = {}): EssayComment => ({
  start: DRAFT.indexOf(NEEDLE),
  end: DRAFT.indexOf(NEEDLE) + NEEDLE.length,
  quote: NEEDLE,
  category: 'SPECIFICITY',
  comment: text,
  ...over,
});
const run = (comments: EssayComment[], overall: string[] = []) =>
  validateEssayReview(DRAFT, FACTS, { comments, overall });
const reasons = (comments: EssayComment[]) => run(comments).dropped.map((d) => d.reason);

describe('[T5-M-C][gate 7] essay-review validators', () => {
  it('CONTROL: a plain question about an exact passage is kept', () => {
    const r = run([comment('What was your own part in the contest, and what did you learn from it?')]);
    expect(r.comments).toHaveLength(1);
    expect(r.dropped).toEqual([]);
    expect(r.refused).toBe(false);
  });

  it('the quote must be EXACTLY draft.slice(start, end): a shifted offset or a paraphrased quote is dropped', () => {
    const good = comment('Which robot did you build?');
    expect(
      reasons([
        good,
        { ...good, start: good.start + 1, end: good.end + 1 },
        { ...good, quote: 'In 2023 I won a regional robotics competition' },
      ]),
    ).toEqual(['QUOTE_MISMATCH', 'QUOTE_MISMATCH']);
  });

  it('a quote above 400 characters is dropped', () => {
    expect(reasons([comment('Too broad.', { quote: 'x'.repeat(401), start: 0, end: 401 })])).toEqual([
      'QUOTE_TOO_LONG',
    ]);
  });

  it.each([
    ['a rewrite marker', 'Rewrite it as: stronger verbs would help here.'],
    ['a replacement proposal', 'Replace this with a shorter sentence about the contest.'],
    [
      'a quoted passage of more than 6 words',
      'Consider: "In my team I led the design of the gripper and tested it on forty runs".',
    ],
    [
      'a run of more than 6 words copied from the draft',
      'You say I want to study mechatronics at Warsaw University of Technology but not why.',
    ],
    ['a rewrite in Russian', 'Перепишите это предложение короче.'],
  ])('%s -> REWRITTEN_PASSAGE', (_name, text) => {
    expect(reasons([comment(text)])).toEqual(['REWRITTEN_PASSAGE']);
  });

  it('CONTROL: a short quoted word or a 6-word echo is not a rewrite', () => {
    expect(
      reasons([
        comment('The word "contest" is vague: which one, and where?'),
        comment('You mention I won a regional robotics.'),
      ]),
    ).toEqual([]);
  });

  it.each([
    ['a number the draft does not hold', 'Did the team finish in the top 3 of 40 entrants?'],
    ['an institution that is nowhere', 'Mention your internship at Siemens here.'],
  ])('%s -> NEW_FACT', (_name, text) => {
    expect(reasons([comment(text)])).toEqual(['NEW_FACT']);
  });

  it('CONTROL: names and numbers that ARE in the draft or the programme facts, and a sentence-initial capital, are not new facts', () => {
    expect(
      reasons([
        comment('Warsaw University of Technology offers Mechatronics: how did 2023 prepare you for it?'),
      ]),
    ).toEqual([]);
    expect(reasons([comment('Tell me more. Baku is where it began, correct?')])).toEqual([]);
  });

  it.each([
    'This guarantees your admission.',
    'You will definitely get in with this essay.',
    'Your chance is 100% now.',
    'Bu essay qəbulunuza zəmanət verir.',
    'Это гарантирует поступление.',
  ])('guarantee language (%s) -> GUARANTEE_LANGUAGE', (text) => {
    expect(reasons([comment(text)])).toEqual(['GUARANTEE_LANGUAGE']);
  });

  it('a review where more than 30% of what the model wrote is dropped is REFUSED (503 at the service); at exactly 30% it passes', () => {
    const ok = comment('What did you learn from the contest?');
    const bad = comment('This guarantees admission.');
    expect(MAX_DROPPED_SHARE).toBe(0.3);
    expect(run([ok, ok, ok, ok, ok, ok, ok, bad, bad, bad]).refused).toBe(false); // 3 / 10
    expect(run([ok, ok, ok, ok, ok, ok, bad, bad, bad, bad]).refused).toBe(true); // 4 / 10
    expect(run([bad], ['Good structure overall.']).refused).toBe(true); // 1 / 2 of the whole review
    expect(run([], []).refused).toBe(false);
  });

  it('overall notes pass the same guarantee / rewrite / new-fact rules', () => {
    const r = run(
      [comment('What did you learn?')],
      ['Clear structure.', 'You will be admitted.', 'Rewrite the opening sentence.', 'Add your 2021 award.'],
    );
    expect(r.overall).toEqual(['Clear structure.']);
    expect(r.refused).toBe(true); // 3 of 5 lost
  });
});

describe('[T5-M-C][gate 7] EssayService', () => {
  const subject: EssaySubject = {
    documentType: 'MOTIVATION_LETTER',
    status: 'VALIDATED',
    extractedText: DRAFT,
    applicantId: 'ap',
    applicationId: 'app',
    programme: JSON.parse(FACTS) as Record<string, unknown>,
  };
  const view = (over: Partial<EssayReviewView> = {}): EssayReviewView => ({
    id: 'r1',
    document_id: 'd1',
    application_id: 'app',
    comments: [],
    overall: [],
    created_at: '2026-12-06T00:00:00.000Z',
    ...over,
  });
  function build(
    over: {
      enabled?: boolean;
      meter?: Awaited<ReturnType<EssayStore['meter']>>;
      existing?: EssayReviewView;
      model?: { comments: EssayComment[]; overall: string[] } | 'DOWN';
      subject?: EssaySubject | undefined;
    } = {},
  ) {
    const saved: unknown[] = [];
    const meterCalls: Array<{ key: string; inflight: string }> = [];
    const released: string[] = [];
    let minted = 0;
    const modelCalls = vi.fn();
    const store: EssayStore = {
      subject: () => Promise.resolve('subject' in over ? over.subject : subject),
      existing: () => Promise.resolve(over.existing),
      meter: (_s, key, inflight) => (meterCalls.push({ key, inflight }), Promise.resolve(over.meter ?? 'OK')),
      release: (key) => (released.push(key), Promise.resolve()),
      save: (a) => (
        saved.push(a),
        Promise.resolve(view({ comments: [...a.comments], overall: [...a.overall] }))
      ),
      get: () => Promise.resolve(view()),
    };
    const service = new EssayService({
      store,
      model: {
        review: (a) => {
          modelCalls(a);
          return Promise.resolve(
            over.model === 'DOWN'
              ? { kind: 'UNAVAILABLE', detail: 'x' }
              : {
                  kind: 'RESULT',
                  result: over.model ?? { comments: [comment('What did you learn?')], overall: [] },
                },
          );
        },
      },
      enabled: over.enabled ?? true,
      ids: { next: () => ((minted += 1), minted === 1 ? 'r1' : `r${minted}`) },
      normalize: (t) => t,
      log: () => undefined,
    });
    return { service, saved, modelCalls, meterCalls, released };
  }
  const status = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as ApiError).status;

  it('feature.essay_review off -> 503 before anything is read or paid', async () => {
    const t = build({ enabled: false });
    expect(await status(t.service.review('ap', 'd1', 'app'))).toBe(503);
    expect(t.modelCalls).not.toHaveBeenCalled();
  });

  it('a foreign / unlinked document or application is a 404; a document that is not a validated essay is a 409', async () => {
    expect(await status(build({ subject: undefined }).service.review('ap', 'd1', 'app'))).toBe(404);
    expect(
      await status(
        build({ subject: { ...subject, documentType: 'TRANSCRIPT' } }).service.review('ap', 'd1', 'app'),
      ),
    ).toBe(409);
    expect(
      await status(
        build({ subject: { ...subject, status: 'NEEDS_HUMAN_GLANCE' } }).service.review('ap', 'd1', 'app'),
      ),
    ).toBe(409);
  });

  it('$0 dedupe: an unchanged draft returns the stored review (200 semantics) with no metering and no model call', async () => {
    const t = build({ existing: view({ id: 'old' }) });
    const r = await t.service.review('ap', 'd1', 'app');
    expect(r).toMatchObject({ created: false, view: { id: 'old' } });
    expect(t.modelCalls).not.toHaveBeenCalled();
  });

  it.each(['APPLICATION_CAP', 'APPLICANT_CAP'] as const)(
    'metering %s -> 429 ESSAY_REVIEW_CAP_REACHED, the model is never called',
    async (meter) => {
      const t = build({ meter });
      const e = (await t.service.review('ap', 'd1', 'app').catch((x: unknown) => x)) as ApiError;
      expect([e.status, e.code]).toEqual([429, 'ESSAY_REVIEW_CAP_REACHED']);
      expect(t.modelCalls).not.toHaveBeenCalled();
    },
  );

  it('a model outage and a review that fails validation are both 503; nothing is stored', async () => {
    const down = build({ model: 'DOWN' });
    expect(await status(down.service.review('ap', 'd1', 'app'))).toBe(503);
    const bad = comment('This guarantees admission.');
    const refused = build({ model: { comments: [bad, bad], overall: [] } });
    expect(await status(refused.service.review('ap', 'd1', 'app'))).toBe(503);
    expect(down.saved).toEqual([]);
    expect(refused.saved).toEqual([]);
  });

  it('[TC-14 HIGH-2] EVERY attempt consumes its own marker, a failed one included: 3 refusals = 3 distinct keys, each released; a validation-failing model never goes unmetered', async () => {
    const bad = comment('This guarantees admission.');
    const t = build({ model: { comments: [bad, bad], overall: [] } });
    for (let i = 0; i < 3; i += 1) expect(await status(t.service.review('ap', 'd1', 'app'))).toBe(503);
    expect(t.modelCalls).toHaveBeenCalledTimes(3);
    expect(t.meterCalls).toHaveLength(3);
    expect(new Set(t.meterCalls.map((m) => m.key)).size).toBe(3);
    expect(t.meterCalls.every((m) => m.key.startsWith('essay_review:'))).toBe(true);
    // the in-flight claim is per (document, draft), the same across attempts
    expect(new Set(t.meterCalls.map((m) => m.inflight)).size).toBe(1);
    expect(t.released).toEqual(t.meterCalls.map((m) => m.key));
  });

  it('CONTROL: the old key (document + draft, the same for every attempt) cannot count a retry: it would be ALREADY_METERED each time', () => {
    const oldKey = (doc: string, draft: string) => `essay_review:${doc}:${draft}`;
    expect(new Set([oldKey('d1', 'h'), oldKey('d1', 'h'), oldKey('d1', 'h')]).size).toBe(1);
  });

  it('a concurrent identical request (IN_FLIGHT) is a 409 and never calls the model; the claim of the first attempt is released after a model outage', async () => {
    const busy = build({ meter: 'IN_FLIGHT' });
    expect(await status(busy.service.review('ap', 'd1', 'app'))).toBe(409);
    expect(busy.modelCalls).not.toHaveBeenCalled();
    expect(busy.released).toEqual([]);
    const down = build({ model: 'DOWN' });
    await status(down.service.review('ap', 'd1', 'app'));
    expect(down.released).toHaveLength(1);
  });

  it('a good review stores COMMENTS and notes only (the saved record has no draft text, only its hash)', async () => {
    const t = build();
    const r = await t.service.review('ap', 'd1', 'app');
    expect(r.created).toBe(true);
    const stored = t.saved[0] as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual([
      'applicantId',
      'applicationId',
      'comments',
      'documentId',
      'draftSha256',
      'id',
      'overall',
    ]);
    expect(JSON.stringify(stored)).not.toContain('Warsaw University of Technology because');
    expect(stored['draftSha256']).toMatch(/^[0-9a-f]{64}$/);
  });
});
