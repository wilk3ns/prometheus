import { describe, expect, it } from 'vitest';
import {
  applicationTimerHandlers,
  NoticeSender,
  type DueTimer,
  type NoticeRequest,
} from '../src/modules/apps/index.js';
import type { ApplicationNoticeData } from '../src/modules/apps/app/notices.js';
import {
  materialChangeOf,
  type MaterialBaseline,
  type MaterialChange,
} from '../src/modules/apps/domain/material-change.js';
import { translationWaiverLanguagesOf } from '../src/modules/apps/domain/blueprint.js';
import { baselineOf } from '../src/modules/commerce/domain/material-baseline.js';
import {
  VEST_BACKSTOP_MS,
  VEST_REARM_MS,
  vestStallStep,
  VEST_STALL_EVENT_MS,
  VEST_STALL_P1_MS,
} from '../src/modules/commerce/domain/cfo-guards.js';
import { purgeTimersOf } from '../src/modules/vault/domain/purge-timers.js';
import { toUuid } from '../src/durable/durable-types.js';

const base = (over: Partial<MaterialBaseline> = {}): MaterialBaseline => ({
  tuitionAnnualEur: 4000,
  instructionLanguage: 'en',
  annualBudgetEur: 6000,
  specVersion: 3,
  ...over,
});

describe('[HUMAN-2][FO-T6-4][ruling 1] materialChangeOf: language and tuition against the frozen baseline', () => {
  const rows: Array<[string, MaterialBaseline | null, string, number | null, MaterialChange]> = [
    [
      'no baseline -> BASELINE_MISSING (no automatic outcome)',
      null,
      'en',
      4000,
      { kind: 'BASELINE_MISSING' },
    ],
    ['no verified tuition -> FACTS_MISSING', base(), 'en', null, { kind: 'FACTS_MISSING' }],
    ['both missing: the baseline is answered first', null, 'en', null, { kind: 'BASELINE_MISSING' }],
    [
      '[L-1] language changed + tuition unreadable -> MATERIAL language (not hidden by FACTS_MISSING)',
      base(),
      'de',
      null,
      { kind: 'MATERIAL', reasons: ['INSTRUCTION_LANGUAGE_CHANGED'] },
    ],
    [
      '[L-1] CONTROL: same language + tuition unreadable -> FACTS_MISSING',
      base(),
      'en',
      null,
      { kind: 'FACTS_MISSING' },
    ],
    ['nothing moved -> NONE', base(), 'en', 4000, { kind: 'NONE' }],
    [
      'language changed -> MATERIAL',
      base(),
      'de',
      4000,
      { kind: 'MATERIAL', reasons: ['INSTRUCTION_LANGUAGE_CHANGED'] },
    ],
    [
      '+16.7 % and +EUR 501 -> MATERIAL tuition',
      base({ tuitionAnnualEur: 3000, annualBudgetEur: 99_999 }),
      'en',
      3501,
      {
        kind: 'MATERIAL',
        reasons: ['MATERIAL_TUITION_INCREASE'],
      },
    ],
    [
      '16 % but only +EUR 500 -> MINOR (EUR 500 is not above the floor)',
      base({ tuitionAnnualEur: 3125, annualBudgetEur: 99_999 }),
      'en',
      3625,
      {
        kind: 'MINOR',
        fromTuitionEur: 3125,
        toTuitionEur: 3625,
      },
    ],
    [
      '+EUR 900 but only 14 % -> MINOR (the percentage floor)',
      base({ tuitionAnnualEur: 6400, annualBudgetEur: 99_999 }),
      'en',
      7300,
      {
        kind: 'MINOR',
        fromTuitionEur: 6400,
        toTuitionEur: 7300,
      },
    ],
    [
      'exactly 15 % and above EUR 500 -> MINOR (strictly above 15 %)',
      base({ tuitionAnnualEur: 4000, annualBudgetEur: 99_999 }),
      'en',
      4600,
      {
        kind: 'MINOR',
        fromTuitionEur: 4000,
        toTuitionEur: 4600,
      },
    ],
    [
      'a small rise that crosses the buyer budget -> MATERIAL',
      base({ annualBudgetEur: 4050 }),
      'en',
      4100,
      {
        kind: 'MATERIAL',
        reasons: ['MATERIAL_TUITION_INCREASE'],
      },
    ],
    [
      'already above the budget at checkout and no increase -> NONE',
      base({ annualBudgetEur: 3000 }),
      'en',
      4000,
      { kind: 'NONE' },
    ],
    [
      'already above the budget and a tiny increase -> MATERIAL (it rose AND is over budget)',
      base({ annualBudgetEur: 3000 }),
      'en',
      4010,
      {
        kind: 'MATERIAL',
        reasons: ['MATERIAL_TUITION_INCREASE'],
      },
    ],
    [
      'a price DROP is never material -> MINOR',
      base(),
      'en',
      3000,
      { kind: 'MINOR', fromTuitionEur: 4000, toTuitionEur: 3000 },
    ],
    [
      'baseline tuition 0 and any rise over EUR 500 -> MATERIAL (no division by zero)',
      base({ tuitionAnnualEur: 0, annualBudgetEur: 99_999 }),
      'en',
      600,
      {
        kind: 'MATERIAL',
        reasons: ['MATERIAL_TUITION_INCREASE'],
      },
    ],
    [
      'baseline tuition 0, rise of EUR 500 -> MINOR',
      base({ tuitionAnnualEur: 0, annualBudgetEur: 99_999 }),
      'en',
      500,
      {
        kind: 'MINOR',
        fromTuitionEur: 0,
        toTuitionEur: 500,
      },
    ],
    [
      'language AND tuition both material -> both reasons',
      base({ annualBudgetEur: 99_999 }),
      'it',
      5000,
      {
        kind: 'MATERIAL',
        reasons: ['INSTRUCTION_LANGUAGE_CHANGED', 'MATERIAL_TUITION_INCREASE'],
      },
    ],
  ];
  it.each(rows)('%s', (_name, baseline, language, tuition, expected) => {
    expect(materialChangeOf(baseline, { instructionLanguage: language, tuitionAnnualEur: tuition })).toEqual(
      expected,
    );
  });
});

describe('[ruling 1] baselineOf: all four columns or none', () => {
  const facts = { tuitionAnnualEur: 4000, instructionLanguage: 'en', specVersion: 3 };
  it('a complete set of facts and a stated budget freezes all four columns', () => {
    expect(baselineOf(facts, 6000)).toEqual({
      baseline_tuition_annual_eur: 4000,
      baseline_instruction_language: 'en',
      baseline_annual_budget_eur: 6000,
      baseline_spec_version: 3,
    });
  });
  it.each([
    ['no budget', facts, null],
    ['no tuition', { ...facts, tuitionAnnualEur: null }, 6000],
    ['no language', { ...facts, instructionLanguage: null }, 6000],
    ['no spec version', { ...facts, specVersion: null }, 6000],
  ] as const)('CONTROL: %s -> no baseline at all (never a partial one)', (_n, f, budget) => {
    expect(baselineOf(f, budget)).toBeUndefined();
  });
});

describe('[ruling 4] vestStallStep: elapsed time pages, it never vests', () => {
  const D = 86_400_000;
  const none = { d14: false, d30: false };
  it('13 d 23 h: no page, look again in 24 h (POLL)', () => {
    expect(vestStallStep(0, 14 * D - 3_600_000, none)).toEqual({
      nextRunInMs: VEST_REARM_MS,
      raise: null,
      mode: 'POLL',
    });
  });
  it('14 d: ONE ops page (REWARD_VEST_STALLED_OPS_14D), still POLL; once raised it is not raised again', () => {
    expect(vestStallStep(0, VEST_STALL_P1_MS, none)).toEqual({
      nextRunInMs: VEST_REARM_MS,
      raise: 'REWARD_VEST_STALLED_OPS_14D',
      mode: 'POLL',
    });
    expect(vestStallStep(0, 15 * D, { d14: true, d30: false }).raise).toBeNull();
  });
  it('30 d: the 30-day page, EVENT mode, the weekly backstop', () => {
    expect(vestStallStep(0, VEST_STALL_EVENT_MS, { d14: true, d30: false })).toEqual({
      nextRunInMs: VEST_BACKSTOP_MS,
      raise: 'REWARD_VEST_STALLED_30D',
      mode: 'EVENT',
    });
  });
  it('37 d with both pages out: no page, +7 d; a 30-day hold that never paged at 14 d raises only the 30-day page', () => {
    expect(vestStallStep(0, 37 * D, { d14: true, d30: true })).toEqual({
      nextRunInMs: VEST_BACKSTOP_MS,
      raise: null,
      mode: 'EVENT',
    });
    expect(vestStallStep(0, 31 * D, none).raise).toBe('REWARD_VEST_STALLED_30D');
  });
});

describe('[ruling 2] translationWaiverLanguagesOf', () => {
  it('reads a well-formed list (sorted, de-duplicated)', () => {
    expect(
      translationWaiverLanguagesOf({ accepted_languages_without_translation: ['it', 'en', 'en'] }),
    ).toEqual(['en', 'it']);
  });
  it.each([
    ['absent', {}],
    ['not an array', { accepted_languages_without_translation: 'en' }],
    ['a three-letter code', { accepted_languages_without_translation: ['eng'] }],
    ['an upper-case code', { accepted_languages_without_translation: ['EN'] }],
    ['a non-string entry', { accepted_languages_without_translation: ['en', 4] }],
    [
      'more than 10 entries',
      { accepted_languages_without_translation: Array.from({ length: 11 }, () => 'en') },
    ],
  ])('CONTROL: %s -> no waiver at all (fails closed)', (_n, req) => {
    expect(translationWaiverLanguagesOf(req)).toEqual([]);
  });
});

describe('[F-17] purgeTimersOf', () => {
  it('a warning 7 days before and the DUE timer at the clock, both keyed by the epoch second', () => {
    const at = new Date('2027-05-01T10:00:00Z');
    const epoch = at.getTime() / 1000;
    const [warn, due] = purgeTimersOf('doc-1', at);
    expect(warn).toMatchObject({
      kind: 'VAULT_PURGE_WARNING_7D',
      dedupeKey: `vault-purge-warn:doc-1:${epoch}`,
      payload: { purge_after_epoch: epoch },
    });
    expect(warn?.runAt.getTime()).toBe(at.getTime() - 7 * 86_400_000);
    expect(due).toMatchObject({ kind: 'VAULT_PURGE_DUE', dedupeKey: `vault-purge:doc-1:${epoch}` });
    expect(due?.runAt).toEqual(at);
  });
});

describe('[reviewer MEDIUM] the PORTAL_CHECK Telegram push is once-only per fire', () => {
  const APP = toUuid('0190a1b2-0000-7000-8000-0000000000aa');
  const timer = (n: number): DueTimer => ({
    id: '0190a1b2-0000-7000-8000-0000000000bb',
    kind: 'PORTAL_CHECK_7D',
    dedupeKey: `portal-check:${APP}:${n}`,
    targetId: APP,
    payload: { n },
    runAt: new Date('2027-03-01T00:00:00Z'),
    attempts: 0,
  });
  const data: ApplicationNoticeData = {
    applicantId: '0190a1b2-0000-7000-8000-0000000000a1',
    recipient: { email: 'a@example.test', language: 'en' },
    universityName: 'U',
    portalUrl: 'https://portal.example',
    portalCheckWanted: true,
    status: 'SUBMITTED',
    officialDeadlineAt: null,
    missingMandatory: 0,
  };
  const build = (opts: { rearmThrowsOnce?: boolean } = {}) => {
    const armed = new Set<number>();
    const pushes: string[] = [];
    let throwNext = opts.rearmThrowsOnce === true;
    const handlers = applicationTimerHandlers({
      store: {} as never,
      notices: { send: () => Promise.resolve() },
      facts: { application: () => Promise.resolve(data) },
      incidents: {
        raise: () => Promise.resolve(),
        raiseIn: () => Promise.resolve(),
        resolveIn: () => Promise.resolve(0),
        resolve: () => Promise.resolve(0),
      },
      log: () => undefined,
      portalCheck: {
        portalCheckState: () => Promise.resolve({ wanted: true }),
        rearmPortalCheck: (_a, n) => {
          if (throwNext) {
            throwNext = false;
            return Promise.reject(new Error('db blip'));
          }
          const first = !armed.has(n);
          armed.add(n);
          return Promise.resolve(first);
        },
      },
      pushPortalCheck: () => (pushes.push('push'), Promise.resolve(true)),
    });
    return { run: (t: DueTimer) => handlers.PORTAL_CHECK_7D?.(t), pushes };
  };

  it('a retry of the same fire (the first run crashed after the push) does not push a second message; the first run does', async () => {
    const t = build();
    await t.run(timer(1));
    expect(t.pushes).toHaveLength(1);
    await t.run(timer(1)); // markFired never happened: the sweep dispatches the same timer again
    expect(t.pushes).toHaveLength(1);
  });

  it('a re-arm that fails sends no push at all and the retry sends exactly one (the push never precedes its marker)', async () => {
    const t = build({ rearmThrowsOnce: true });
    await expect(t.run(timer(1))).rejects.toThrow('db blip');
    expect(t.pushes).toHaveLength(0);
    await t.run(timer(1));
    expect(t.pushes).toHaveLength(1);
  });
});

describe('[reviewer NIT] a deadline notice without a deadline date is skipped, never sent with 1970-01-01', () => {
  const enqueued: string[] = [];
  const sender = (deadline: Date | null) =>
    new NoticeSender(
      {
        application: () =>
          Promise.resolve({
            applicantId: 'a',
            recipient: { email: 'a@example.test', language: 'en' },
            universityName: 'U',
            portalUrl: null,
            portalCheckWanted: false,
            status: 'COLLECTING_DOCS',
            officialDeadlineAt: deadline,
            missingMandatory: 2,
          }),
      } as never,
      {
        enqueue: (req) => {
          enqueued.push(JSON.stringify(req.payload));
          return Promise.resolve('ENQUEUED' as const);
        },
      },
      'https://app.example',
    );
  const request: NoticeRequest = {
    kind: 'DEADLINE',
    which: '14D',
    dedupeKey: 'k' as never,
    applicationId: toUuid('0190a1b2-0000-7000-8000-0000000000aa'),
  };
  it('no deadline on file -> SKIPPED_NOT_PENDING and nothing enqueued; control: with a date it is sent with that date', async () => {
    expect(await sender(null).send(request)).toBe('SKIPPED_NOT_PENDING');
    expect(enqueued).toEqual([]);
    expect(await sender(new Date('2027-07-15T12:00:00Z')).send(request)).toBe('SENT');
    expect(enqueued[0]).toContain('2027-07-15');
    expect(enqueued[0]).not.toContain('1970');
  });
});
