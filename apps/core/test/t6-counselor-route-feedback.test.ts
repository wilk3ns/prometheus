import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { AppEnv } from '../src/http/context.js';
import { counselorRoutes } from '../src/modules/counselor/http/routes.js';
import type { CounselorService } from '../src/modules/counselor/app/counselor-service.js';
import type { CounselorFeedbackPort, FeedbackPrompt, TurnResult } from '../src/modules/counselor/index.js';

const APPLICANT = '0190a4f2-7b3c-7cde-8f12-0123456789ab';
const MESSAGE = '0190a4f2-7b3c-7cde-8f12-0123456789cd';
const PROMPT: FeedbackPrompt = {
  token: `v1.${'a'.repeat(40)}`,
  subject_type: 'COUNSELOR_REPLY',
  target_id: MESSAGE,
  surface_code: 'counselor.reply',
  expires_at: '2027-01-10T10:30:00.000Z',
};

const reply = (result: 'PASSED' | 'HUMAN_ESCALATED'): TurnResult => ({
  kind: 'REPLY',
  text: 'hello',
  result,
  isAiGenerated: result === 'PASSED',
  messageId: MESSAGE,
  disclosure: null,
});

function appWith(turn: TurnResult, feedback?: CounselorFeedbackPort) {
  const app = new Hono<AppEnv>();
  app.use(async (c, next) => {
    c.set('auth', { applicantId: APPLICANT, sessionId: 'session-1', profileCompleted: true });
    await next();
  });
  const spec = counselorRoutes({
    service: { answerTurn: () => Promise.resolve(turn) } as unknown as CounselorService,
    history: { readHistory: () => Promise.resolve([]), takeoverActive: () => Promise.resolve(false) },
    facts: { language: () => Promise.resolve('en' as const) },
    scrub: (t) => t,
    ...(feedback === undefined ? {} : { feedback }),
  }).find((r) => r.method === 'POST');
  if (spec === undefined) throw new Error('no route');
  app.post(spec.path, (c) => spec.handler(c));
  return app;
}

const ask = (app: Hono<AppEnv>) =>
  app.request('/api/v1/counselor/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'hi' }),
  });

/** [T6-M-B2][ENG-T6 5.2 fb] the `_feedback_prompt` rides a counselor answer; it is a courtesy and never fails the answer. */
describe('[T6-M-B2] counselor route: _feedback_prompt', () => {
  it('carries the prompt of the feedback engine, with the session and the stored message id', async () => {
    const seen: unknown[] = [];
    const res = await ask(
      appWith(reply('PASSED'), { promptFor: (a) => (seen.push(a), Promise.resolve(PROMPT)) }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>)['_feedback_prompt']).toEqual(PROMPT);
    expect(seen).toEqual([
      { applicantId: APPLICANT, sessionId: 'session-1', messageId: MESSAGE, result: 'PASSED' },
    ]);
  });

  it("hands the result to the engine unchanged: the sacred-path decision is the engine's, and a null offer adds no field", async () => {
    const seen: string[] = [];
    const res = await ask(
      appWith(reply('HUMAN_ESCALATED'), { promptFor: (a) => (seen.push(a.result), Promise.resolve(null)) }),
    );
    expect(seen).toEqual(['HUMAN_ESCALATED']);
    expect(await res.json()).not.toHaveProperty('_feedback_prompt');
  });

  it('CONTROL: a failing feedback engine does not fail the answer (200, no prompt); without an engine there is no field', async () => {
    const failing = await ask(
      appWith(reply('PASSED'), { promptFor: () => Promise.reject(new Error('db down')) }),
    );
    expect(failing.status).toBe(200);
    const body = (await failing.json()) as Record<string, unknown>;
    expect(body['reply']).toBe('hello');
    expect(body).not.toHaveProperty('_feedback_prompt');
    expect(await (await ask(appWith(reply('PASSED')))).json()).not.toHaveProperty('_feedback_prompt');
  });

  it('a human takeover has no reply and never asks the engine', async () => {
    let asked = false;
    const res = await ask(
      appWith({ kind: 'TAKEOVER' }, { promptFor: () => ((asked = true), Promise.resolve(PROMPT)) }),
    );
    expect(res.status).toBe(200);
    expect(asked).toBe(false);
    expect(await res.json()).toMatchObject({ human_takeover: true, reply: null });
  });
});
