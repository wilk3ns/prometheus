import { describe, expect, it } from 'vitest';
import { AccountDeleteBlockedReason, ApiError, ProblemDetails } from '@prometheus/contracts';
import { problemResponse } from '../src/http/problem.js';
import type { AppContext } from '../src/http/context.js';
import { AccountErasureService, type ErasureStore } from '../src/modules/commerce/app/erasure-service.js';
import type { ErasureFacts } from '../src/modules/commerce/domain/erasure.js';

/**
 * [T4-G6][U-2][CONSULT-7 Q2] The refusal of an account deletion carries a TYPED `blocked_reason` (the contract; `detail`
 * is only a hint), rendered beside `notice_copy_key` and `Retry-After` exactly as COPY-U1 / ENG-T4 §4.4 specify.
 */
const NO_FACTS: ErasureFacts = {
  openOrder: false,
  openObligation: false,
  refundAwaitingApproval: false,
  manualRefundPending: false,
  openDispute: false,
};

function serviceWith(facts: Partial<ErasureFacts>): AccountErasureService {
  const store: ErasureStore = {
    markRequested: () => Promise.resolve('MARKED'),
    deleteQuotes: () => Promise.resolve(0),
    startDsrClock: () => Promise.resolve(true),
    facts: () => Promise.resolve({ ...NO_FACTS, ...facts }),
    erase: () => Promise.reject(new Error('not used')),
  };
  return new AccountErasureService({
    store,
    orders: { openOrderIds: () => Promise.resolve([]), requestClose: () => Promise.resolve(undefined) },
    kick: () => Promise.resolve(),
    log: () => undefined,
    closeWaitMs: 0,
  });
}

async function refusalOf(facts: Partial<ErasureFacts>): Promise<{ response: Response; body: unknown }> {
  const error = await serviceWith(facts)
    .prepare('00000000-0000-7000-8000-000000000001')
    .then(() => undefined)
    .catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  const response = problemResponse({ get: () => 'trace-1' } as unknown as AppContext, error as ApiError);
  return { response, body: await response.clone().json() };
}

describe('[T4-G6][U-2] typed blocked_reason of a refused account deletion', () => {
  it('SETTLEMENT_IN_FLIGHT: 409, blocked_reason, Retry-After 900, no COPY-U1 key', async () => {
    const { response, body } = await refusalOf({ openObligation: true });
    const parsed = ProblemDetails.parse(body);
    expect(response.status).toBe(409);
    expect(parsed).toMatchObject({
      code: 'ACCOUNT_DELETE_PAYMENT_IN_FLIGHT',
      blocked_reason: 'SETTLEMENT_IN_FLIGHT',
    });
    expect(parsed.notice_copy_key).toBeUndefined();
    expect(response.headers.get('retry-after')).toBe('900');
  });

  it('MANUAL_REFUND_PENDING: blocked_reason + its COPY-U1 key, no Retry-After', async () => {
    const { response, body } = await refusalOf({ manualRefundPending: true });
    expect(ProblemDetails.parse(body)).toMatchObject({
      blocked_reason: 'MANUAL_REFUND_PENDING',
      notice_copy_key: 'account.delete.blocked_manual_refund',
    });
    expect(response.headers.get('retry-after')).toBeNull();
  });

  it('OPEN_PAYMENT_DISPUTE: blocked_reason + its COPY-U1 key, no Retry-After', async () => {
    const { response, body } = await refusalOf({ openDispute: true, manualRefundPending: true });
    expect(ProblemDetails.parse(body)).toMatchObject({
      blocked_reason: 'OPEN_PAYMENT_DISPUTE',
      notice_copy_key: 'account.delete.blocked_dispute',
    });
    expect(response.headers.get('retry-after')).toBeNull();
  });

  it('the contract enum is exactly the three reasons (a fourth must be a conscious contract change)', () => {
    expect([...AccountDeleteBlockedReason.options].sort()).toEqual([
      'MANUAL_REFUND_PENDING',
      'OPEN_PAYMENT_DISPUTE',
      'SETTLEMENT_IN_FLIGHT',
    ]);
  });
});

describe('[B-7][M-4] the D2 close-wait does not poll while a refund awaits approval', () => {
  function waitingService(
    facts: Partial<ErasureFacts>,
    closeWaitMs: number,
    sleep: (ms: number) => Promise<void>,
  ) {
    const store: ErasureStore = {
      markRequested: () => Promise.resolve('MARKED'),
      deleteQuotes: () => Promise.resolve(0),
      startDsrClock: () => Promise.resolve(true),
      facts: () => Promise.resolve({ ...NO_FACTS, openOrder: true, ...facts }),
      erase: () => Promise.reject(new Error('not used')),
    };
    return new AccountErasureService({
      store,
      orders: { openOrderIds: () => Promise.resolve(['o1']), requestClose: () => Promise.resolve(undefined) },
      kick: () => Promise.resolve(),
      log: () => undefined,
      closeWaitMs,
      sleep,
    });
  }
  const id = '00000000-0000-7000-8000-000000000001';

  it('an open order plus an awaiting leg: 409 at once, the stubbed sleep is called 0 times', async () => {
    let sleeps = 0;
    const svc = waitingService({ refundAwaitingApproval: true }, 10_000, () => {
      sleeps += 1;
      return Promise.resolve();
    });
    const error = await svc.prepare(id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(sleeps).toBe(0);
  });

  it('CONTROL: an open order with no awaiting leg still waits (the sleep is called) and then refuses', async () => {
    let sleeps = 0;
    const svc = waitingService({ openObligation: true }, 20, async () => {
      sleeps += 1;
      await new Promise<void>((r) => setTimeout(r, 15));
    });
    const error = await svc.prepare(id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(sleeps).toBeGreaterThan(0);
  });
});
