import { ApiProblemError } from '@prometheus/api-client';
import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { vendorAdapters } from '../adapters/ports';
import { VendorStepError } from '../adapters/types';

/**
 * The client retry contract of `POST /orders` and `POST /orders/parent-link` (ENG-T8 gate R4, Q1.1). An answer that says "not now" (a 503
 * with `Retry-After`, or 409 ORDER_CLOSING_IN_PROGRESS) is asked again by itself: at most CREATE_ATTEMPTS sends in all, each after the
 * server's `Retry-After` plus a random 0..RETRY_JITTER_MS, for the same quote. Every other answer is the caller's at once.
 *
 * A Turnstile token is single-use and is spent before the server may refuse, so each attempt gets its own (`humanCheck`: the quote shows a
 * campaign). With Turnstile off the port still answers a token, and it is still sent: a create without one counts as unverified.
 */
export const CREATE_ATTEMPTS = 4;
export const RETRY_JITTER_MS = 1000;
/** `Retry-After` of ORDER_CLOSING_IN_PROGRESS, should a proxy have dropped the header. */
const ORDER_CLOSING_RETRY_S = 2;

/** No token could be obtained in this browser: nothing was sent. */
export class HumanCheckUnavailable extends Error {
  override readonly name = 'HumanCheckUnavailable';
}
/** The page moved on (another payer card, view or language) between two attempts: nothing more is sent. */
export class CreateStopped extends Error {
  override readonly name = 'CreateStopped';
}

/** The seconds the server asks to wait before the same create is sent again, or `null` when the answer is not one to repeat. */
export function repeatAfterSeconds(error: unknown): number | null {
  if (!(error instanceof ApiProblemError)) return null;
  if (error.code === 'ORDER_CLOSING_IN_PROGRESS') return error.retryAfterSeconds ?? ORDER_CLOSING_RETRY_S;
  return error.status === 503 ? (error.retryAfterSeconds ?? null) : null;
}

export interface CreateAttempts<T> {
  readonly humanCheck: boolean;
  /** Where a visible challenge may render. */
  readonly host: HTMLElement;
  readonly locale: UiLocale;
  readonly signal: AbortSignal;
  readonly send: (turnstileToken: string | undefined) => Promise<T>;
  readonly pause?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

const pauseFor = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

function assertGoing(signal: AbortSignal): void {
  if (signal.aborted) throw new CreateStopped('create stopped');
}

async function freshToken(a: Pick<CreateAttempts<unknown>, 'host' | 'locale' | 'signal'>): Promise<string> {
  try {
    const vendors = await vendorAdapters();
    return await vendors.captcha.token(a.host, a.locale, 'checkout', a.signal);
  } catch (cause) {
    assertGoing(a.signal);
    if (cause instanceof VendorStepError) throw new HumanCheckUnavailable('no token', { cause });
    throw cause;
  }
}

export async function createWithRetry<T>(a: CreateAttempts<T>): Promise<T> {
  const pause = a.pause ?? pauseFor;
  const random = a.random ?? Math.random;
  for (let attempt = 1; ; attempt += 1) {
    assertGoing(a.signal);
    const token = a.humanCheck ? await freshToken(a) : undefined;
    assertGoing(a.signal);
    try {
      return await a.send(token);
    } catch (error) {
      const after = repeatAfterSeconds(error);
      if (after === null || attempt >= CREATE_ATTEMPTS) throw error;
      await pause(after * 1000 + Math.floor(random() * RETRY_JITTER_MS), a.signal);
    }
  }
}
