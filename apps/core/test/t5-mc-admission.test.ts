import { describe, expect, it } from 'vitest';
import { SandboxBusyError } from '@prometheus/infra-ports';
import { DEFAULT_STEP_RETRY, type DurableIo } from '../src/modules/apps/index.js';
import { retryBudgetSeconds, SANDBOX_STEP_RETRY } from '../src/modules/vault/index.js';
import type { SandboxJobPort } from '../src/modules/vault/app/ports.js';
import { build, sandboxOk } from './support/wf04-fakes.js';

/**
 * [T5-M-C][gate 6][TC-14 HIGH-3] admission control of the sandbox. The sandbox does ONE job at a time; a burst of confirms used to
 * spend the retry budget of every workflow against its "busy" answer until the budget ran out and the run ended with no verdict.
 * Now the sandbox call sits behind a queue of the pool's size and its step retries for the better part of an hour. This file proves
 * the property with a simulated sandbox and DBOS-style step retries; the real queue is exercised by `t5-mc-cycle2.it.ts`.
 */
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** DBOS semantics in miniature: a failing step is retried `maxAttempts` times (with a short pause) and then throws. */
function retryingIo(maxAttempts: number): DurableIo {
  return {
    step: async (_name, fn, ..._durable) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await fn();
        } catch (error) {
          if (attempt >= maxAttempts) throw error;
          await sleep(3);
        }
      }
    },
    sleep: () => Promise.resolve(),
  };
}

/** A queue of `size` slots shared by every caller: callers wait their turn, spending no retry attempts. */
function queue(size: number): (port: SandboxJobPort) => SandboxJobPort {
  let free = size;
  const waiting: Array<() => void> = [];
  return (port) => ({
    async run(id, handling) {
      if (free === 0) await new Promise<void>((resolve) => waiting.push(resolve));
      else free -= 1;
      try {
        return await port.run(id, handling);
      } finally {
        const next = waiting.shift();
        if (next === undefined) free += 1;
        else next();
      }
    },
  });
}

/** A one-job-at-a-time sandbox: a second concurrent call is answered busy, as the real one does. */
function singleSlotSandbox() {
  const state = { busy: false, ran: 0, peak: 0 };
  return {
    state,
    run: async (): Promise<ReturnType<typeof sandboxOk>> => {
      if (state.busy) throw new SandboxBusyError(1);
      state.busy = true;
      state.peak = Math.max(state.peak, 1);
      try {
        await sleep(25);
        state.ran += 1;
        return sandboxOk();
      } finally {
        state.busy = false;
      }
    },
  };
}

async function burst(options: { queue: boolean; attempts: number; count: number }) {
  const sbx = singleSlotSandbox();
  const gate = queue(1);
  const outcomes: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const runs = Array.from({ length: options.count }, () => {
    const t = build({ sandboxRun: () => sbx.run() });
    const io = retryingIo(options.attempts);
    const direct: SandboxJobPort = { run: (id, handling) => t.validator.sandboxJob(io, id, handling) };
    const port = options.queue ? gate(direct) : direct;
    return t.validator.run(io, t.work.documentId, port).then((o) => {
      outcomes.push(o);
      events.push(...t.events);
    });
  });
  await Promise.all(runs);
  return { outcomes, events, ran: sbx.state.ran };
}

describe('[T5-M-C][TC-14 HIGH-3] admission control', () => {
  it('the sandbox step retries for more than 30 minutes; the default step budget (about two minutes) did not', () => {
    expect(retryBudgetSeconds(SANDBOX_STEP_RETRY)).toBeGreaterThanOrEqual(30 * 60);
    expect(retryBudgetSeconds(DEFAULT_STEP_RETRY)).toBeLessThan(5 * 60);
  });

  it('12 concurrent validations behind a queue of ONE: every document reaches a verdict, none is refused for "busy"', async () => {
    const r = await burst({ queue: true, attempts: 3, count: 12 });
    expect(r.outcomes).toHaveLength(12);
    expect(r.outcomes, JSON.stringify(r.events)).toEqual(Array(12).fill('VALIDATED'));
    expect(r.ran).toBe(12);
    expect(r.events.filter((e) => e['event'] === 'DOCUMENT_VALIDATION_FAILED')).toEqual([]);
  });

  it('CONTROL: the same burst WITHOUT the queue and a retry budget of 3 exhausts at least one document into the terminal PROCESSING_FAILED path', async () => {
    const r = await burst({ queue: false, attempts: 3, count: 12 });
    const failed = r.events.filter((e) => e['event'] === 'DOCUMENT_VALIDATION_FAILED');
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(r.outcomes.filter((o) => o === 'REJECTED').length).toBe(failed.length);
    expect(r.ran).toBeLessThan(12);
  });
});
