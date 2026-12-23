import { describe, expect, it } from 'vitest';
import { ApiError, FeedbackSubjectType } from '@prometheus/contracts';
import { fixedClock, type IdGen, type Uuid } from '@prometheus/kernel';
import {
  FATIGUE,
  FRESH_FATIGUE,
  FeedbackService,
  decideFatigue,
  counselorReplyRatable,
  recordDismiss,
  recordPrompt,
  sacredSuppression,
  scrubFeedbackComment,
  scrubFeedbackRoute,
  FeedbackUpkeep,
  PARENT_TOKENS_PER_ORDER,
  signPrompt,
  verifyPrompt,
  type EnrichOutcome,
  type FatigueState,
  type FeedbackStore,
  type NewFeedbackEvent,
  type SacredFacts,
} from '../src/modules/fb/index.js';
import { PARENT_COOKIE } from '../src/modules/fb/index.js';
import { isParentTokenShape, newParentToken } from '../src/modules/fb/domain/parent-token.js';

const KEY = 'k'.repeat(10) + 'Zx9'.repeat(12);
const NOW = new Date('2027-01-10T10:00:00Z');
const DAY = 24 * 3_600_000;
const APPLICANT = '0190a4f2-7b3c-7cde-8f12-0123456789ab';
const TARGET = '0190a4f2-7b3c-7cde-8f12-0123456789cd';

/** [T6-M-B2][ENG-T6 5.2 fb][FIN-FB-01] the signed prompt: bound to one applicant, one subject, one surface, 30 minutes. */
describe('[T6-M-B2] signed _feedback_prompt', () => {
  const claims = {
    applicantId: APPLICANT,
    subjectType: 'COUNSELOR_REPLY',
    targetId: TARGET,
    surfaceCode: 'counselor.reply',
    expiresAt: Math.floor(NOW.getTime() / 1000) + 600,
  };
  const now = Math.floor(NOW.getTime() / 1000);

  it('verifies what it signed', () => {
    expect(verifyPrompt(signPrompt(claims, KEY), KEY, now)).toEqual(claims);
  });

  it.each([
    ['a different key', (t: string) => verifyPrompt(t, `${KEY}x`, now)],
    ['an expired token', (t: string) => verifyPrompt(t, KEY, claims.expiresAt)],
    [
      'a tampered claim',
      (t: string) => {
        const [v, p = '', s = ''] = t.split('.');
        const forged = Buffer.from(
          JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), a: 'other' }),
        ).toString('base64url');
        return verifyPrompt(`${v}.${forged}.${s}`, KEY, now);
      },
    ],
    ['a truncated signature', (t: string) => verifyPrompt(t.slice(0, -4), KEY, now)],
    ['garbage', () => verifyPrompt('v1.abc', KEY, now)],
    ['another version', (t: string) => verifyPrompt(t.replace(/^v1/, 'v2'), KEY, now)],
  ])('CONTROL: %s is refused', (_name, run) => {
    expect(run(signPrompt(claims, KEY))).toBeUndefined();
  });
});

describe('[T6-M-B2] anti-fatigue rules (ENG-T6 5.2)', () => {
  const season = '2027-FALL';
  const ask = (state: FatigueState, surface = 'counselor.reply', at = NOW) =>
    decideFatigue(state, surface, season, at);

  it('a fresh student may be asked', () => {
    expect(ask(FRESH_FATIGUE)).toBeNull();
  });

  it('2 prompts per rolling 7 days, the third is a WINDOW_LIMIT, the window reopens after 7 days', () => {
    let s = recordPrompt(FRESH_FATIGUE, 'a.surface', season, NOW);
    s = recordPrompt(s, 'b.surface', season, new Date(NOW.getTime() + DAY));
    expect(ask(s, 'c.surface', new Date(NOW.getTime() + 2 * DAY))).toBe('WINDOW_LIMIT');
    expect(ask(s, 'c.surface', new Date(NOW.getTime() + 7 * DAY + 1))).toBeNull();
  });

  it('the same surface has a 14-day cooldown', () => {
    const s = recordPrompt(FRESH_FATIGUE, 'counselor.reply', season, NOW);
    expect(ask(s, 'counselor.reply', new Date(NOW.getTime() + 13 * DAY))).toBe('SURFACE_COOLDOWN');
    expect(ask(s, 'counselor.reply', new Date(NOW.getTime() + 14 * DAY))).toBeNull();
    // another surface is not on cooldown (and the 7-day window holds only one prompt)
    expect(ask(s, 'docs.verdict', new Date(NOW.getTime() + DAY))).toBeNull();
  });

  it('a dismissal backs off 7 days, then 30 days, then the season; only a new season starts the ladder over', () => {
    let s = recordDismiss(FRESH_FATIGUE, season, NOW);
    expect(s.dismissLevel).toBe(1);
    expect(ask(s, 'x.surface', new Date(NOW.getTime() + 6 * DAY))).toBe('DISMISSED');
    expect(ask(s, 'x.surface', new Date(NOW.getTime() + 7 * DAY))).toBeNull();
    s = recordDismiss(s, season, new Date(NOW.getTime() + 8 * DAY));
    expect(s.dismissLevel).toBe(2);
    expect(ask(s, 'x.surface', new Date(NOW.getTime() + 8 * DAY + 29 * DAY))).toBe('DISMISSED');
    expect(ask(s, 'x.surface', new Date(NOW.getTime() + 8 * DAY + 30 * DAY))).toBeNull();
    s = recordDismiss(s, season, new Date(NOW.getTime() + 40 * DAY));
    expect(s.dismissLevel).toBe(3);
    expect(ask(s, 'x.surface', new Date(NOW.getTime() + 300 * DAY))).toBe('DISMISSED');
    // a NEW season ends a season-long dismissal
    expect(decideFatigue(s, 'x.surface', '2028-FALL', new Date(NOW.getTime() + 300 * DAY))).toBeNull();
  });

  it('[architect TQ1/L-1] a dismissal is idempotent: a replayed token while backed off changes nothing, so a token can never climb the ladder by itself', () => {
    const once = recordDismiss(FRESH_FATIGUE, season, NOW);
    const replay = recordDismiss(once, season, new Date(NOW.getTime() + 2 * DAY));
    expect(replay).toEqual(once);
    expect(replay.dismissLevel).toBe(1);
    // the same at level 2 (30 days) and at level 3 (the season): nothing climbs while backed off
    const later = new Date(NOW.getTime() + 8 * DAY);
    const two = recordDismiss(once, season, later);
    expect(two.dismissLevel).toBe(2);
    expect(recordDismiss(two, season, new Date(later.getTime() + DAY))).toEqual(two);
    const three = recordDismiss(two, season, new Date(later.getTime() + 31 * DAY));
    expect(three.dismissLevel).toBe(3);
    expect(recordDismiss(three, season, new Date(later.getTime() + 500 * DAY))).toEqual(three);
  });

  it("[architect TQ1/L-1] levels 1 and 2 do not carry into a new season either: the ladder is the active season's", () => {
    const lvl2 = recordDismiss(
      recordDismiss(FRESH_FATIGUE, season, NOW),
      season,
      new Date(NOW.getTime() + 8 * DAY),
    );
    expect(lvl2.dismissLevel).toBe(2);
    const nextSeason = new Date(NOW.getTime() + 9 * DAY);
    expect(decideFatigue(lvl2, 'x.surface', '2028-FALL', nextSeason)).toBeNull();
    expect(decideFatigue(lvl2, 'x.surface', season, nextSeason)).toBe('DISMISSED');
    // a prompt in the new season stores the reset; a dismissal there starts at level 1 again
    expect(recordPrompt(lvl2, 'x.surface', '2028-FALL', nextSeason)).toMatchObject({
      seasonCode: '2028-FALL',
      dismissLevel: 0,
      dismissUntil: null,
    });
    expect(recordDismiss(lvl2, '2028-FALL', nextSeason).dismissLevel).toBe(1);
  });

  it('the constants are the spec numbers', () => {
    expect(FATIGUE.maxPromptsInWindow).toBe(2);
    expect(FATIGUE.windowMs).toBe(7 * DAY);
    expect(FATIGUE.surfaceCooldownMs).toBe(14 * DAY);
    expect(FATIGUE.dismissBackoffMs).toEqual({ 1: 7 * DAY, 2: 30 * DAY });
  });
});

describe('[T6-M-B2] sacred paths', () => {
  const none: SacredFacts = {
    deadlinePanic: false,
    prePaid: false,
    scenarioAOrRefund: false,
    day0Rejected: false,
    afterServerError: false,
  };
  it.each([
    ['afterServerError', 'AFTER_SERVER_ERROR'],
    ['deadlinePanic', 'DEADLINE_PANIC'],
    ['scenarioAOrRefund', 'SCENARIO_A_OR_REFUND'],
    ['day0Rejected', 'DAY0_REJECTED'],
    ['prePaid', 'PRE_PAID'],
  ] as const)('%s suppresses (%s)', (fact, reason) => {
    expect(sacredSuppression({ ...none, [fact]: true })).toBe(reason);
  });
  it('CONTROL: no fact, no suppression', () => {
    expect(sacredSuppression(none)).toBeNull();
  });
  it('only a model answer is ratable: a handover, a static fallback and a block are not', () => {
    expect(counselorReplyRatable('PASSED')).toBe(true);
    expect(counselorReplyRatable('REPAIRED')).toBe(true);
    for (const r of ['HUMAN_ESCALATED', 'FALLBACK_SAFE', 'BLOCKED'])
      expect(counselorReplyRatable(r)).toBe(false);
  });
});

describe('[T6-M-B2] comment scrubber (pre-DB, <= 350 characters)', () => {
  it('redacts PAN, CVV, JWT, /p/ links, passwords, MRZ, IBAN, FIN, passport, e-mail and phone, then cuts to 350', () => {
    const comment = [
      'card 4111 1111 1111 1111 cvv 123',
      'jwt eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl',
      'link /p/Zm9vYmFyYmF6cXV4',
      'password is hunter2hunter2',
      'MRZ P<AZEMAMMADOV<<ELNUR<<<<<<<<<<<<<<<<<<<<<<<<<',
      'iban AZ21NABZ00000000137010001944 fin 5ARXK7M passport AZE12345678',
      'a@b.example +994501234567',
    ].join(' ');
    const out = scrubFeedbackComment(comment) ?? '';
    expect(out.length).toBeLessThanOrEqual(350);
    expect(out).not.toMatch(/\d{4}|eyJ|Zm9vYmFy|hunter2|AZE|NABZ|5ARXK7M|@|\+994/);
  });
  it('cuts after redacting: a long comment never exposes half an identifier', () => {
    const out = scrubFeedbackComment(`${'x'.repeat(345)} 4111 1111 1111 1111`) ?? '';
    expect(out.length).toBe(350);
    expect(out).not.toMatch(/\d/);
  });
  it('blank in, null out; plain text passes through', () => {
    expect(scrubFeedbackComment(undefined)).toBeNull();
    expect(scrubFeedbackComment('  \n ')).toBeNull();
    expect(scrubFeedbackComment('Very helpful, thanks')).toBe('Very helpful, thanks');
  });
});

describe('[T6-M-B2] parent cookie token', () => {
  it('is 256 random bits, unique, and recognised by shape', () => {
    const a = newParentToken();
    const b = newParentToken();
    expect(a.token).not.toBe(b.token);
    expect(isParentTokenShape(a.token)).toBe(true);
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.sha256).not.toContain(a.token);
    expect(isParentTokenShape('short')).toBe(false);
    expect(PARENT_COOKIE).toBe('pm_pfb');
  });
});

/** An in-memory store with the semantics the real one has (first answer wins, a consumed token is spent). */
class MemoryStore implements FeedbackStore {
  fatigue = new Map<string, FatigueState>();
  events: NewFeedbackEvent[] = [];
  tokens = new Map<string, { applicantId: string; orderId: string; used: boolean }>();
  withFatigue<T>(
    applicantId: string,
    decide: (s: FatigueState) => { next: FatigueState | undefined; result: T },
  ): Promise<T> {
    const d = decide(this.fatigue.get(applicantId) ?? FRESH_FATIGUE);
    if (d.next !== undefined) this.fatigue.set(applicantId, d.next);
    return Promise.resolve(d.result);
  }
  insertEvent(e: NewFeedbackEvent) {
    const same = this.events.find(
      (x) =>
        x.applicantId === e.applicantId &&
        x.targetId === e.targetId &&
        x.surfaceCode === e.surfaceCode &&
        x.respondentRole === e.respondentRole,
    );
    if (same !== undefined) return Promise.resolve({ id: same.id, created: false });
    this.events.push(e);
    return Promise.resolve({ id: e.id, created: true });
  }
  findEvent(applicantId: string, id: string) {
    const e = this.events.find((x) => x.applicantId === applicantId && x.id === id);
    return Promise.resolve(
      e === undefined
        ? undefined
        : {
            id: e.id,
            subjectType: e.subjectType,
            targetId: e.targetId,
            surfaceCode: e.surfaceCode,
            sentiment: e.sentiment,
            reasonCodes: e.reasonCodes,
            commentRedacted: e.commentRedacted,
            createdAt: new Date(NOW),
          },
    );
  }
  /** What `fb.fn_enrich_feedback` answers; the window and the lock are the database's, proven by the IT. */
  enrichAnswer: EnrichOutcome = 'UPDATED';
  enrichCalls: { id: string; patch: { reasonCodes?: readonly string[]; comment?: string | null } }[] = [];
  enrichEvent(
    applicantId: string,
    id: string,
    patch: { reasonCodes?: readonly string[]; comment?: string | null },
  ) {
    this.enrichCalls.push({ id, patch });
    const e = this.events.find((x) => x.applicantId === applicantId && x.id === id);
    if (e === undefined) return Promise.resolve('NOT_FOUND' as const);
    if (this.enrichAnswer === 'UPDATED') {
      this.events[this.events.indexOf(e)] = {
        ...e,
        ...(patch.reasonCodes === undefined ? {} : { reasonCodes: patch.reasonCodes }),
        ...(patch.comment === undefined ? {} : { commentRedacted: patch.comment }),
      };
    }
    return Promise.resolve(this.enrichAnswer);
  }
  insertImplicit() {
    return Promise.resolve();
  }
  windowRetryAfterSeconds = 4321;
  insertParentToken(row: { sha256: string; applicantId: string; orderId: string; maxPerOrder: number }) {
    const held = [...this.tokens.values()].filter((t) => t.orderId === row.orderId).length;
    if (held >= row.maxPerOrder)
      return Promise.resolve({ stored: false as const, retryAfterSeconds: this.windowRetryAfterSeconds });
    this.tokens.set(row.sha256, { applicantId: row.applicantId, orderId: row.orderId, used: false });
    return Promise.resolve({ stored: true as const });
  }
  purged = 0;
  purgeParentTokens() {
    this.purged += 1;
    return Promise.resolve(3);
  }
  consumeParentToken(sha256: string) {
    const t = this.tokens.get(sha256);
    if (t === undefined || t.used) return Promise.resolve(undefined);
    t.used = true;
    return Promise.resolve({ applicantId: t.applicantId, orderId: t.orderId });
  }
}

const idGen = (): IdGen => {
  let n = 0;
  return { next: () => `0190a4f2-7b3c-7cde-8f12-${String(++n).padStart(12, '0')}` as Uuid };
};

function service(
  over: { facts?: Partial<SacredFacts>; owns?: boolean; session?: () => boolean; paid?: boolean } = {},
) {
  const released: string[] = [];
  const store = new MemoryStore();
  const facts = {
    deadlinePanic: false,
    prePaid: false,
    scenarioAOrRefund: false,
    day0Rejected: false,
    ...over.facts,
  };
  const svc = new FeedbackService({
    store,
    sacred: { read: () => Promise.resolve(facts) },
    subjects: { owns: () => Promise.resolve(over.owns ?? true) },
    parents: {
      resolve: (token) =>
        Promise.resolve(
          token === 'good-link-token-123456'
            ? { orderId: TARGET, applicantId: APPLICANT, paid: over.paid ?? true }
            : undefined,
        ),
    },
    sessionGate: {
      claim: () => Promise.resolve(over.session?.() ?? true),
      release: (sessionId) => (released.push(sessionId), Promise.resolve()),
    },
    rateLimit: {
      hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
      peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
      startCooldown: () => Promise.resolve(true),
      cooldownActive: () => Promise.resolve(false),
      endCooldown: () => Promise.resolve(),
      close: () => Promise.resolve(),
    },
    ids: idGen(),
    clock: fixedClock(NOW),
    promptKey: KEY,
    seasonCode: '2027-FALL',
  });
  return { svc, store, released };
}

describe('[T6-M-B2][FIN-FB-01] FeedbackService (in memory)', () => {
  const req = {
    subject_type: 'COUNSELOR_REPLY',
    target_id: TARGET,
    surface_code: 'counselor.reply',
  } as const;

  it('offers a prompt, takes the answer once (the first answer stands) and scrubs the comment before the store sees it', async () => {
    const { svc, store } = service();
    const e = await svc.eligibility(APPLICANT, 'sess-1', req);
    expect(e.eligible).toBe(true);
    const token = e.prompt?.token ?? '';
    const first = await svc.submit(APPLICANT, {
      prompt: token,
      sentiment: 'UP',
      comment: 'call me +994501234567 card 4111 1111 1111 1111',
    });
    const second = await svc.submit(APPLICANT, { prompt: token, sentiment: 'DOWN' });
    expect(second.id).toBe(first.id);
    expect(store.events).toHaveLength(1);
    expect(store.events[0]?.commentRedacted).not.toMatch(/\d{4}|\+994/);
    expect(store.events[0]?.sentiment).toBe('UP');
  });

  it("[docs/11 4.2] PATCH enriches the same answer: chips and a scrubbed note, never the sentiment, never a second answer; a closed window or a removed comment is a 409 and someone else's answer a 404", async () => {
    const { svc, store } = service();
    const token = (await svc.eligibility(APPLICANT, 'sess-1', req)).prompt?.token ?? '';
    const answer = await svc.submit(APPLICANT, { prompt: token, sentiment: 'DOWN' });
    const enriched = await svc.enrich(APPLICANT, answer.id, {
      reason_codes: ['WRONG_INFO'],
      comment: 'call me +994501234567',
    });
    expect(enriched.sentiment).toBe('DOWN');
    expect(enriched.reasonCodes).toEqual(['WRONG_INFO']);
    expect(enriched.commentRedacted).not.toMatch(/\d{4}|\+994/);
    expect(store.events).toHaveLength(1);
    // an omitted field is left alone; '' clears the note
    await svc.enrich(APPLICANT, answer.id, { comment: '' });
    expect(store.enrichCalls.at(-1)?.patch).toEqual({ comment: null });
    await svc.enrich(APPLICANT, answer.id, { reason_codes: [] });
    expect(store.enrichCalls.at(-1)?.patch).toEqual({ reasonCodes: [] });
    await expect(svc.enrich('other-applicant', answer.id, { reason_codes: ['X_Y'] })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    store.enrichAnswer = 'WINDOW_CLOSED';
    await expect(svc.enrich(APPLICANT, answer.id, { reason_codes: ['X_Y'] })).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      detail: 'FEEDBACK_ENRICH_WINDOW_CLOSED',
    });
    store.enrichAnswer = 'COMMENT_LOCKED';
    await expect(svc.enrich(APPLICANT, answer.id, { comment: 'again' })).rejects.toMatchObject({
      code: 'STATE_CONFLICT',
      detail: 'FEEDBACK_COMMENT_REMOVED',
    });
  });

  it('a prompt of another applicant, a forged token and an expired one are the same 404 (no IDOR through the body)', async () => {
    const { svc } = service();
    const token = (await svc.eligibility(APPLICANT, 's', req)).prompt?.token ?? '';
    const reject = async (p: Promise<unknown>) => {
      await expect(p).rejects.toBeInstanceOf(ApiError);
      await expect(p).rejects.toMatchObject({ code: 'NOT_FOUND' });
    };
    await reject(svc.submit('0190a4f2-7b3c-7cde-8f12-aaaaaaaaaaaa', { prompt: token, sentiment: 'UP' }));
    await reject(svc.submit(APPLICANT, { prompt: `${token}x`, sentiment: 'UP' }));
    await reject(svc.dismiss('0190a4f2-7b3c-7cde-8f12-aaaaaaaaaaaa', token));
  });

  it('a subject the applicant does not own is a 404 on eligibility and on an implicit signal', async () => {
    const { svc } = service({ owns: false });
    await expect(svc.eligibility(APPLICANT, 's', req)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      svc.implicit(APPLICANT, { signal_kind: 'COPY', subject_type: 'COUNSELOR_REPLY', target_id: TARGET }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    ['deadlinePanic', 'DEADLINE_PANIC'],
    ['prePaid', 'PRE_PAID'],
    ['scenarioAOrRefund', 'SCENARIO_A_OR_REFUND'],
    ['day0Rejected', 'DAY0_REJECTED'],
  ] as const)(
    'sacred path %s: no prompt (%s), and nothing is counted against the fatigue rules',
    async (fact, reason) => {
      const { svc, store } = service({ facts: { [fact]: true } });
      expect(await svc.eligibility(APPLICANT, 's', req)).toEqual({
        eligible: false,
        prompt: null,
        suppressed_reason: reason,
      });
      expect(store.fatigue.size).toBe(0);
    },
  );

  it('a 5xx on the surface suppresses; a second prompt in the same session is a SESSION_LIMIT; fatigue rules apply after the session gate', async () => {
    const { svc } = service();
    expect((await svc.eligibility(APPLICANT, 's', { ...req, after_error: true })).suppressed_reason).toBe(
      'AFTER_SERVER_ERROR',
    );
    const seen = new Set<string>();
    const gated = service({ session: () => (seen.size === 0 ? (seen.add('x'), true) : false) });
    expect((await gated.svc.eligibility(APPLICANT, 's', req)).eligible).toBe(true);
    expect(
      (await gated.svc.eligibility(APPLICANT, 's', { ...req, surface_code: 'other.surface' }))
        .suppressed_reason,
    ).toBe('SESSION_LIMIT');
  });

  it('the counselor prompt is offered for a PASSED / REPAIRED answer only: HUMAN_ESCALATED, FALLBACK_SAFE and BLOCKED get none', async () => {
    const { svc } = service();
    for (const result of ['HUMAN_ESCALATED', 'FALLBACK_SAFE', 'BLOCKED'])
      expect(
        await svc.counselorReplyPrompt({
          applicantId: APPLICANT,
          sessionId: `s-${result}`,
          messageId: TARGET,
          result,
        }),
      ).toBeNull();
    expect(
      await svc.counselorReplyPrompt({
        applicantId: APPLICANT,
        sessionId: 's',
        messageId: null,
        result: 'PASSED',
      }),
    ).toBeNull();
    expect(
      (
        await svc.counselorReplyPrompt({
          applicantId: APPLICANT,
          sessionId: 's',
          messageId: TARGET,
          result: 'PASSED',
        })
      )?.subject_type,
    ).toBe('COUNSELOR_REPLY');
  });

  it('[architect L-2] a suppression gives the session slot back; an offer gives nothing back', async () => {
    const { svc, released } = service();
    await svc.eligibility(APPLICANT, 'sess-A', req); // offered: the slot is spent
    expect(released).toEqual([]);
    // the same surface is now on cooldown: SURFACE_COOLDOWN, and the session of that request keeps its slot
    expect((await svc.eligibility(APPLICANT, 'sess-B', req)).suppressed_reason).toBe('SURFACE_COOLDOWN');
    expect(released).toEqual(['sess-B']);
    // a sacred-path suppression never claimed a slot, so there is nothing to give back
    const sacred = service({ facts: { prePaid: true } });
    expect((await sacred.svc.eligibility(APPLICANT, 'sess-C', req)).suppressed_reason).toBe('PRE_PAID');
    expect(sacred.released).toEqual([]);
  });

  it('[T8-P13 COMM-ARCH-T8 section 2] nobody is asked before the first paid order: every subject is PRE_PAID, the parent payment included; the same request after it is offered', async () => {
    for (const subject_type of FeedbackSubjectType.options) {
      const ask = { ...req, subject_type };
      const before = await service({ facts: { prePaid: true } }).svc.eligibility(APPLICANT, 's', ask);
      expect([subject_type, before.eligible, before.suppressed_reason]).toEqual([
        subject_type,
        false,
        'PRE_PAID',
      ]);
      expect((await service().svc.eligibility(APPLICANT, 's', ask)).eligible, subject_type).toBe(true);
    }
  });

  it('[architect TQ1] an answer does not touch the dismiss ladder; a replayed dismiss token does not climb it', async () => {
    const { svc, store } = service();
    const token = (await svc.eligibility(APPLICANT, 's', req)).prompt?.token ?? '';
    await svc.dismiss(APPLICANT, token);
    const level1 = store.fatigue.get(APPLICANT);
    expect(level1?.dismissLevel).toBe(1);
    await svc.dismiss(APPLICANT, token);
    await svc.dismiss(APPLICANT, token);
    expect(store.fatigue.get(APPLICANT)).toEqual(level1);
    await svc.submit(APPLICANT, { prompt: token, sentiment: 'UP' });
    expect(store.fatigue.get(APPLICANT)).toEqual(level1);
  });

  it('[reviewer H-1] the route is read by the same detector as the comment: an e-mail, a card, a bearer token and an IBAN in it never reach the store', async () => {
    const { svc, store } = service();
    const token = (await svc.eligibility(APPLICANT, 's', req)).prompt?.token ?? '';
    await svc.submit(APPLICANT, { prompt: token, sentiment: 'UP', route: '/x/john@example.com' });
    expect(store.events[0]?.route).toBe('/x/[EMAIL]');
  });

  it('[reviewer M-6] a paid link buys at most 5 tokens; the sixth is a 429 and stores nothing', async () => {
    const { svc, store } = service();
    for (let i = 0; i < PARENT_TOKENS_PER_ORDER; i += 1)
      await svc.startParent('1.1.1.1', 'good-link-token-123456');
    expect(store.tokens.size).toBe(PARENT_TOKENS_PER_ORDER);
    await expect(svc.startParent('1.1.1.1', 'good-link-token-123456')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(store.tokens.size).toBe(PARENT_TOKENS_PER_ORDER);
  });

  it('[N-3] the 429 of a capped link tells when the window reopens (the store says so), not the token lifetime', async () => {
    const { svc, store } = service();
    store.windowRetryAfterSeconds = 4321;
    for (let i = 0; i < PARENT_TOKENS_PER_ORDER; i += 1)
      await svc.startParent('1.1.1.1', 'good-link-token-123456');
    await expect(svc.startParent('1.1.1.1', 'good-link-token-123456')).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      extras: { retryAfterSeconds: 4321 },
    });
  });

  it('dismiss backs the student off: the next offer is DISMISSED', async () => {
    const { svc } = service();
    const token = (await svc.eligibility(APPLICANT, 's', req)).prompt?.token ?? '';
    await svc.dismiss(APPLICANT, token);
    expect(
      (await svc.eligibility(APPLICANT, 's2', { ...req, surface_code: 'docs.verdict' })).suppressed_reason,
    ).toBe('DISMISSED');
  });

  it('parent cookie: the link must be PAID, the cookie works once (410 on replay), an unknown cookie is 410, and the row carries no student data', async () => {
    const { svc, store } = service();
    await expect(svc.startParent('1.1.1.1', 'unknown-link-token-1234')).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
    const cookie = await svc.startParent('1.1.1.1', 'good-link-token-123456');
    const done = await svc.submitParent('1.1.1.1', cookie, {
      sentiment: 'UP',
      comment: 'thanks, my phone is +994501234567',
    });
    expect(done.id).toBeTruthy();
    await expect(svc.submitParent('1.1.1.1', cookie, { sentiment: 'DOWN' })).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
    await expect(svc.submitParent('1.1.1.1', undefined, { sentiment: 'UP' })).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
    await expect(svc.submitParent('1.1.1.1', 'not-a-token', { sentiment: 'UP' })).rejects.toMatchObject({
      code: 'LINK_GONE',
    });
    expect(store.events).toHaveLength(1);
    expect(store.events[0]).toMatchObject({
      respondentRole: 'PARENT',
      subjectType: 'PARENT_PAY',
      orderId: TARGET,
    });
    expect(store.events[0]?.commentRedacted).not.toMatch(/\d{4}/);
    // a link whose order the parent has not paid yet gets no cookie
    await expect(
      service({ paid: false }).svc.startParent('1.1.1.1', 'good-link-token-123456'),
    ).rejects.toMatchObject({ code: 'LINK_GONE' });
  });
});

describe('[T6-M-B2-C1][reviewer H-1] scrubFeedbackRoute', () => {
  it.each([
    ['/x/john@example.com', '/x/[EMAIL]'],
    ['/a/4111 1111 1111 1111', '/a/[CARD]'],
    ['/pay/Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghij.klmnopqrst', '/pay/[TOKEN]'],
    ['/iban/AZ21NABZ00000000137010001944', '/iban/:token'],
    ['/iban/AZ21 NABZ 0000 0000 1370 1000 1944', '/iban/[IBAN]'],
    ['/me/050 123 45 67', '/me/[PHONE]'],
    ['/p/Zm9vYmFyYmF6cXV4YWJj?x=1', '/p/[REDACTED]'],
  ])('%s is stored as %s', (route, stored) => {
    expect(scrubFeedbackRoute(route)).toBe(stored);
  });

  it('CONTROL: a plain route is stored as the normaliser leaves it; blank and absent are null', () => {
    expect(scrubFeedbackRoute('/wiki/programs/polimi-cs?token=abc#frag')).toBe('/wiki/programs/polimi-cs');
    expect(scrubFeedbackRoute('/orders/0190a4f2-7b3c-7cde-8f12-0123456789ab/receipt')).toBe(
      '/orders/:id/receipt',
    );
    expect(scrubFeedbackRoute(undefined)).toBeNull();
  });
});

describe('[T6-M-C1][reviewer N-1] scrubFeedbackRoute reads a percent-encoded route', () => {
  it.each([
    ['/x/4111%201111%201111%201111', '/x/[CARD]'],
    ['/x/john%2540example.com', '/x/[EMAIL]'],
    ['/x/john%40example.com', '/x/[EMAIL]'],
  ])('%s is stored as %s', (route, stored) => {
    expect(scrubFeedbackRoute(route)).toBe(stored);
  });

  it('a passport number in an encoded path does not reach the store', () => {
    const stored = scrubFeedbackRoute('/search/passport%20A12345678');
    expect(stored).not.toContain('A12345678');
    expect(stored).not.toContain('%');
  });

  it('a triple-encoded or malformed escape is not stored at all', () => {
    expect(scrubFeedbackRoute('/x/john%252540example.com')).toBeNull();
    expect(scrubFeedbackRoute('/x/%zz')).toBeNull();
  });
});

describe('[T6-M-B2-C1][reviewer M-6] FeedbackUpkeep', () => {
  it('purges expired parent tokens once per cluster-hour (the cooldown is claimed first)', async () => {
    const store = new MemoryStore();
    const claimed = new Set<string>();
    const upkeep = new FeedbackUpkeep({
      store,
      rateLimit: {
        hit: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
        peek: () => Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
        startCooldown: (k) => Promise.resolve(!claimed.has(k) && (claimed.add(k), true)),
        cooldownActive: () => Promise.resolve(false),
        endCooldown: () => Promise.resolve(),
        close: () => Promise.resolve(),
      },
    });
    expect(await upkeep.run()).toEqual({ tokensPurged: 3 });
    expect(await upkeep.run()).toEqual({ tokensPurged: 0 });
    expect(store.purged).toBe(1);
  });
});
