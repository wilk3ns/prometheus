import { loadAiConfig } from '@prometheus/config';
import { loadCoreConfig } from '@prometheus/config/dev';
import { endProcessOnSignals, fetchApp, plainHttp, startManagedServer } from '@prometheus/serve';
import { openDevRuntime } from '../../src/composition/dev.js';
import { buildApp } from '../../src/http/app.js';
import { devReadiness } from '../../src/serve/readiness.js';

/**
 * The child of `sigterm-core-drain.it.ts`: the REAL core runtime (`openCoreRuntime` through the dev composition, over the IT database) behind the REAL lifecycle (`startManagedServer` +
 * `endProcessOnSignals`), wired like `server.ts`: the entry starts the settlement driver and hands `driver.stop()` to the server as `stopClaiming` and `runtime.close()` as `closeRuntime`.
 * Only the vendor is scripted: the payment provider takes `ATTEMPT_MS` to answer, so a settlement attempt (a `CLOSE_ORDER`) is in flight when the signal arrives. Every call of `driver.stop()` is logged.
 *
 * `DRAIN_CHILD_WIRING=no-stop-claiming` is the CONTROL: the entry that forgot `stopClaiming`, so nothing waits for the attempt before the runtime closes.
 * Where a real SIGTERM cannot be delivered (Windows: `kill` terminates the process outright) the test sends an `{ type: 'SIGTERM' }` message and this process emits SIGTERM to itself, which runs the very same listener.
 */
const attemptMs = Number(process.env['DRAIN_CHILD_ATTEMPT_MS'] ?? '2500');
const forgotStopClaiming = process.env['DRAIN_CHILD_WIRING'] === 'no-stop-claiming';
const out = (event: Record<string, unknown>): void => {
  console.log(JSON.stringify(event));
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const config = loadCoreConfig(process.env);
const runtime = await openDevRuntime(config, loadAiConfig(process.env), (adapters) => {
  const fake = adapters.stripeFake;
  fake.retrievePaymentFacts = async (intentId) => {
    out({ event: 'ATTEMPT_IN_FLIGHT', intentId });
    await sleep(attemptMs);
    out({ event: 'ATTEMPT_VENDOR_ANSWERED' });
    return {
      intentId,
      status: 'requires_payment_method',
      amountCents: 0n,
      currency: 'eur',
      metadataOrderId: undefined,
      metadataPricedSha256: undefined,
      cardBinCountry: undefined,
      cardFingerprint: undefined,
      payerEmail: undefined,
      amountRefundedCents: 0n,
      paymentMethodType: undefined,
    };
  };
  fake.cancelPaymentIntent = () => Promise.resolve();
});
const driver = runtime.commerce.driver;
const stopDriver = driver.stop.bind(driver);
driver.stop = async () => {
  out({ event: 'DRIVER_STOP_CALLED' });
  await stopDriver();
  out({ event: 'DRIVER_STOPPED' });
};
const { fetch } = buildApp({ ...runtime, devRoutes: [] });
driver.start();
const server = await startManagedServer({
  service: 'core',
  app: fetchApp(fetch),
  transport: plainHttp,
  port: 0,
  hostname: '127.0.0.1',
  ...(forgotStopClaiming ? {} : { stopClaiming: () => driver.stop() }),
  checks: devReadiness(runtime),
  jobs: [],
  closeRuntime: async () => {
    await runtime.close();
    out({ event: 'RUNTIME_CLOSED' });
  },
  log: out,
});
endProcessOnSignals(server);
process.on('message', (message: unknown) => {
  if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'SIGTERM')
    process.emit('SIGTERM');
});
out({ event: 'CHILD_READY' });
