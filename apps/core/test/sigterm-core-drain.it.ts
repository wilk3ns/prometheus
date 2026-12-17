import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyLocalDefaults } from '../../../scripts/env.mjs';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T8-P6-2][R1 M-8, gate R1 ruling 2][guardrails: settlement obligations are durable and idempotent; a SIGTERM never loses an attempt] the REAL core runtime (`openCoreRuntime` through the dev
 * composition, in a child process behind `startManagedServer` and `endProcessOnSignals`, wired like `server.ts`) receives SIGTERM while a settlement attempt is IN FLIGHT: the payment provider
 * has been called and has not answered. The drain waits for the attempt, the attempt commits through the still open pool, the runtime closes, and the process ends with 0 and `forced: false`.
 * `driver.stop()` is called ONCE for the whole drain: `runtime.close()` no longer stops the driver a second time (the entry stops it first, as `stopClaiming`).
 *
 * CONTROL: the same child wired by an entry that forgot `stopClaiming`. Nothing waits for the attempt; the runtime closes under it and the order stays open. Both halves must hold for the test to mean anything.
 *
 * The signal is a real SIGTERM where the platform has one. Windows has none (`kill` terminates the process outright), so there the test sends the child a message and the child emits SIGTERM to
 * itself: the same listener `endProcessOnSignals` installed runs either way.
 */
const CORE = fileURLToPath(new URL('../', import.meta.url));
const realSignal = process.platform !== 'win32';

interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly events: readonly Record<string, unknown>[];
  readonly output: string;
}

describe('[T8-P6-2][M-8] SIGTERM on the real core runtime with a settlement attempt in flight', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  /** An open order with its close request due now; a child core claims it, and the signal arrives while the provider call is pending. */
  async function signalDuringAttempt(wiring: string, tag: string): Promise<Ended & { orderId: string }> {
    const buyer = await c.buyer(tag);
    const { orderId } = await c.placeOrder(buyer, [cat.t2, cat.t3]);
    expect(await h.runtime.commerce.orders.requestClose(orderId, 'WINDOW_EXPIRED')).toBeDefined();
    const child = spawn(
      process.execPath,
      ['--conditions=@prometheus/source', '--import', 'tsx', 'test/support/core-drain-child.ts'],
      {
        cwd: CORE,
        env: applyLocalDefaults({
          ...process.env,
          CLIENT_IP_HEADER: 'x-prom-client-ip',
          MAIL_FAKE_EVENTS: 'off',
          PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
          CAMPAIGNS_ENABLED: 'false',
          DRAIN_CHILD_WIRING: wiring,
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    const started = Date.now();
    while (!output.includes('ATTEMPT_IN_FLIGHT')) {
      if (child.exitCode !== null || Date.now() - started > 90_000)
        throw new Error(`the settlement attempt never started in the child: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (realSignal) child.kill('SIGTERM');
    else child.send({ type: 'SIGTERM' });
    const { code, signal } = await ended;
    const events = output
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    return { code, signal, events, output, orderId };
  }
  const names = (ended: Ended): string[] => ended.events.map((e) => String(e['event']));

  it('the attempt in flight finishes and commits, driver.stop() runs once, the runtime closes after it and the process exits 0 unforced', async () => {
    const ended = await signalDuringAttempt('with-stop-claiming', 'sigterm-drain');
    expect(ended.signal, ended.output).toBeNull();
    expect(ended.code, ended.output).toBe(0);
    const order = names(ended);
    expect(order.filter((n) => n === 'DRIVER_STOP_CALLED')).toHaveLength(1);
    expect(order.indexOf('DRAIN_START')).toBeGreaterThan(order.indexOf('ATTEMPT_IN_FLIGHT'));
    // the provider answered AFTER the drain began, and the runtime closed only after the attempt was over
    expect(order.indexOf('ATTEMPT_VENDOR_ANSWERED')).toBeGreaterThan(order.indexOf('DRAIN_START'));
    expect(order.indexOf('DRIVER_STOPPED')).toBeGreaterThan(order.indexOf('ATTEMPT_VENDOR_ANSWERED'));
    expect(order.indexOf('RUNTIME_CLOSED')).toBeGreaterThan(order.indexOf('DRIVER_STOPPED'));
    expect(ended.events.find((e) => e['event'] === 'DRAIN_DONE')).toMatchObject({ forced: false });
    // the attempt COMMITTED through the pool that stayed open for it
    expect((await c.orderRow(ended.orderId)).status).toBe('CANCELLED');
    expect((await c.obligations(ended.orderId)).find((o) => o.kind === 'CLOSE_ORDER')?.status).toBe(
      'SUCCEEDED',
    );
  }, 180_000);

  it('[control] an entry without stopClaiming closes the runtime under the attempt: no driver.stop(), the order stays open', async () => {
    const ended = await signalDuringAttempt('no-stop-claiming', 'sigterm-control');
    expect(names(ended)).not.toContain('DRIVER_STOP_CALLED');
    expect((await c.orderRow(ended.orderId)).status).not.toBe('CANCELLED');
  }, 180_000);
});
