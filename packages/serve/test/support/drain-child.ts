import { endProcessOnSignals, fetchApp, plainHttp, startManagedServer } from '../../src/index.js';

/**
 * The child of `serve-drain.it.ts`: the REAL lifecycle (`startManagedServer` + `endProcessOnSignals`, the code the production entries run) around a stub app and a stub runtime, so a real SIGTERM
 * can be sent to a real process. Behaviour by env: `DRAIN_MODE=hang` makes the runtime close never return (the deadline must then end the process with 1); `DRAIN_DEADLINE_MS` shortens the deadline; `DRAIN_HOST` / `DRAIN_PORT` let a container publish it.
 */
const hang = process.env['DRAIN_MODE'] === 'hang';
const deadline = Number(process.env['DRAIN_DEADLINE_MS'] ?? '20000');
const out = (event: Record<string, unknown>): void => {
  console.log(JSON.stringify(event));
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const server = await startManagedServer({
  service: 'drain-child',
  port: Number(process.env['DRAIN_PORT'] ?? '0'),
  hostname: process.env['DRAIN_HOST'] ?? '127.0.0.1',
  drainDeadlineMs: deadline,
  transport: plainHttp,
  app: fetchApp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/slow') {
      out({ event: 'SLOW_STARTED' });
      await sleep(2_500);
      out({ event: 'SLOW_ANSWERED' });
      return new Response('done');
    }
    return new Response('ok');
  }),
  checks: [{ name: 'stub', check: () => Promise.resolve() }],
  jobs: [
    {
      name: 'tick',
      intervalMs: 100,
      run: async () => {
        out({ event: 'JOB_STARTED' });
        await sleep(1_200);
        out({ event: 'JOB_ENDED' });
      },
      onError: () => undefined,
    },
  ],
  closeRuntime: async () => {
    if (hang) await new Promise<never>(() => undefined);
    await sleep(200);
    out({ event: 'RUNTIME_CLOSED' });
  },
  log: out,
});
endProcessOnSignals(server, deadline + 1_000);
