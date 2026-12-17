import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import type { ListenerTls } from './tls.js';

/**
 * The life of one HTTP process (ADR-S-T8-03 `/readyz`, drain). Dev and production entries share it, so what the SIGTERM test proves is what runs in the image.
 *
 *   /healthz  liveness: answered by the app itself, never by this module.
 *   /readyz   readiness: 200 only while the process is not draining and every check passes (database, Valkey, the engine launched); 503 with the names of the failing checks otherwise.
 *             Answered here, before the app, so no route table can shadow it and a draining process stops attracting traffic at once. The answer is cached for {@link READINESS_CACHE_MS}
 *             and concurrent probes share one evaluation (R1 early read M-9: it is unauthenticated, so its cost must not scale with the callers).
 *   drain     SIGTERM / SIGINT: readiness turns 503, the process stops claiming new work (`stopClaiming`), the background jobs stop and finish the run they are in, the server stops accepting and lets
 *             in-flight requests finish, then the runtime closes and the process ends with 0. All of it inside {@link DRAIN_DEADLINE_MS}: a drain that overruns is forced and ends with 1 (a
 *             supervisor that waits longer than the deadline never sees it).
 */
export const DRAIN_DEADLINE_MS = 20_000;
/** One readiness check may take this long before it counts as failed (a probe must never hang the supervisor's own timeout). */
export const READINESS_CHECK_TIMEOUT_MS = 2_000;
/** A readiness answer is reused for this long (1-2 s: a failing dependency is noticed within it, a flood of probes costs one evaluation). */
export const READINESS_CACHE_MS = 1_500;
/** The part of the deadline kept for closing the runtime after in-flight work: `stopClaiming` must be done this long before the deadline. */
export const CLOSE_RESERVE_MS = 6_000;

export interface ReadinessCheck {
  readonly name: string;
  check(): Promise<void>;
}

/** A job that runs every `intervalMs` and never overlaps itself; `intervalMs <= 0` switches it off. */
export interface BackgroundJob {
  readonly name: string;
  readonly intervalMs: number;
  run(): Promise<unknown>;
  /** Called with the failure of one run; the job keeps its schedule. */
  onError(error: unknown): void;
}

/** What answers requests: a WHATWG `fetch` handler (Hono) or a Node request listener (the Astro adapter's handler). */
export type AppHandler =
  | { readonly kind: 'fetch'; readonly fetch: (request: Request) => Response | Promise<Response> }
  | {
      readonly kind: 'node';
      readonly listener: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
    };

export const fetchApp = (fetch: (request: Request) => Response | Promise<Response>): AppHandler => ({
  kind: 'fetch',
  fetch,
});
export const nodeApp = (listener: Extract<AppHandler, { kind: 'node' }>['listener']): AppHandler => ({
  kind: 'node',
  listener,
});

/**
 * How the listener speaks. Production entries use {@link tlsOnly} (TLS 1.2 or higher, certificate and key already validated by `loadListenerTls`); `plainHttp` is the dev and test entries' alone
 * (a fitness test keeps it out of every production entry).
 */
export type Transport = { readonly kind: 'http' } | { readonly kind: 'https'; readonly tls: ListenerTls };
export const plainHttp: Transport = { kind: 'http' };
export const tlsOnly = (tls: ListenerTls): Transport => ({ kind: 'https', tls });

export interface ManagedServerOptions {
  readonly service: string;
  readonly app: AppHandler;
  readonly transport: Transport;
  readonly port: number;
  /** `127.0.0.1` for the dev entries; the production entries bind the one address `resolveBindAddress` returned (the compose file never publishes it: only the edge is published). */
  readonly hostname: string;
  readonly checks: readonly ReadinessCheck[];
  readonly jobs: readonly BackgroundJob[];
  /**
   * Called once when the drain starts: the process must stop claiming NEW work (the settlement driver's `stop()`). It runs beside the jobs and the HTTP drain, and is cut at
   * `deadline - CLOSE_RESERVE_MS`, so its own budget nests inside the process deadline instead of adding to it (R1 early read M-8).
   */
  readonly stopClaiming?: () => Promise<void>;
  /** Closes everything the runtime opened (pools, engine, Valkey). */
  readonly closeRuntime: () => Promise<void>;
  readonly log: (event: Record<string, unknown>) => void;
  /** Overridable for tests only. */
  readonly drainDeadlineMs?: number;
  /** Overridable for tests only (0 caches nothing; concurrent probes still share one evaluation). */
  readonly readinessCacheMs?: number;
}

export interface ManagedServer {
  readonly port: number;
  /** Starts the drain (idempotent); resolves with the exit code the process should end with. */
  shutdown(reason: string): Promise<0 | 1>;
  readonly draining: boolean;
}

async function withTimeout(work: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type EventLog = (event: Record<string, unknown>) => void;

class JobRunner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  constructor(
    private readonly job: BackgroundJob,
    private readonly log: EventLog,
  ) {}

  start(): void {
    if (this.job.intervalMs <= 0) return;
    // a job is silent when it works, so its start is the one line that shows (to a smoke test, to an operator) that the schedule exists
    this.log({ event: 'JOB_STARTED', job: this.job.name, intervalMs: this.job.intervalMs });
    this.timer = setInterval(() => {
      if (this.running !== undefined) return;
      this.running = this.job
        .run()
        .then(() => undefined)
        .catch((error: unknown) => this.job.onError(error))
        .finally(() => {
          this.running = undefined;
        });
    }, this.job.intervalMs);
  }

  /** Stops the schedule and resolves when the run in flight (if any) has ended. */
  async stop(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }
}

/**
 * Starts the schedules of `jobs` (a managed server, or a process with none such as the dev ops-api entry); `stop()` ends them and waits for the runs in flight. Each job that has an interval logs one
 * `JOB_STARTED` line through `log`.
 */
export function startBackgroundJobs(
  jobs: readonly BackgroundJob[],
  log: EventLog,
): { stop(): Promise<void> } {
  const runners = jobs.map((j) => new JobRunner(j, log));
  for (const r of runners) r.start();
  return { stop: async () => void (await Promise.all(runners.map((r) => r.stop()))) };
}

/**
 * The end of a process that has a schedule but no managed server: stop the schedule (waiting for the run in flight), then close the runtime. A schedule that fails to stop is logged and does NOT
 * keep the runtime open: the pools must still be closed.
 */
export async function stopJobsThenClose(
  schedule: { stop(): Promise<void> },
  closeRuntime: () => Promise<void>,
  log: EventLog,
): Promise<void> {
  try {
    await schedule.stop();
  } catch (error) {
    log({ event: 'JOBS_STOP_FAILED', error: error instanceof Error ? error.name : 'unknown' });
  }
  await closeRuntime();
}

interface ReadinessAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const DRAINING: ReadinessAnswer = { status: 503, body: { status: 'draining' } };

/** The probe path of this module (exact, GET only; a query string does not change it). */
function isReadinessRequest(request: IncomingMessage): boolean {
  if (request.method !== 'GET') return false;
  try {
    return new URL(request.url ?? '/', 'http://local').pathname === '/readyz';
  } catch {
    return false;
  }
}

function sendJson(response: ServerResponse, answer: ReadinessAnswer): void {
  const body = JSON.stringify(answer.body);
  response.writeHead(answer.status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

export async function startManagedServer(options: ManagedServerOptions): Promise<ManagedServer> {
  const deadline = options.drainDeadlineMs ?? DRAIN_DEADLINE_MS;
  const cacheMs = options.readinessCacheMs ?? READINESS_CACHE_MS;
  let draining = false;
  let finished: Promise<0 | 1> | undefined;

  const evaluate = async (): Promise<ReadinessAnswer> => {
    const failed: string[] = [];
    await Promise.all(
      options.checks.map(async (c) => {
        try {
          await withTimeout(c.check(), READINESS_CHECK_TIMEOUT_MS);
        } catch {
          failed.push(c.name);
        }
      }),
    );
    return failed.length === 0
      ? { status: 200, body: { status: 'ready', service: options.service } }
      : { status: 503, body: { status: 'unready', failed: failed.sort() } };
  };
  let cached: { readonly at: number; readonly answer: ReadinessAnswer } | undefined;
  let inflight: Promise<ReadinessAnswer> | undefined;
  const readiness = (): Promise<ReadinessAnswer> => {
    if (draining) return Promise.resolve(DRAINING);
    if (cached !== undefined && Date.now() - cached.at < cacheMs) return Promise.resolve(cached.answer);
    inflight ??= evaluate()
      .then((answer) => {
        cached = { at: Date.now(), answer };
        return answer;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };

  const app =
    options.app.kind === 'fetch'
      ? getRequestListener(options.app.fetch, { hostname: options.hostname })
      : options.app.listener;
  const listener = (request: IncomingMessage, response: ServerResponse): void => {
    if (isReadinessRequest(request)) {
      void readiness().then((answer) => sendJson(response, answer));
      return;
    }
    // a draining process closes the connection after the answer, so an in-flight request does not leave a keep-alive socket the drain would wait on
    if (draining) response.setHeader('connection', 'close');
    const failRequest = (error: unknown): void => {
      options.log({
        service: options.service,
        event: 'REQUEST_FAILED',
        error: error instanceof Error ? error.name : 'unknown',
      });
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end();
    };
    try {
      const result = app(request, response);
      if (result instanceof Promise) result.catch(failRequest);
    } catch (error) {
      failRequest(error);
    }
  };

  const listening =
    options.transport.kind === 'https'
      ? createHttpsServer(
          { cert: options.transport.tls.cert, key: options.transport.tls.key, minVersion: 'TLSv1.2' },
          listener,
        )
      : createHttpServer(listener);
  const port = await new Promise<number>((resolve, reject) => {
    listening.once('error', reject);
    listening.listen(options.port, options.hostname, () => {
      listening.off('error', reject);
      resolve((listening.address() as AddressInfo).port);
    });
  });

  const schedule = startBackgroundJobs(options.jobs, (event) =>
    options.log({ service: options.service, ...event }),
  );
  options.log({
    service: options.service,
    event: 'LISTENING',
    port,
    hostname: options.hostname,
    tls: options.transport.kind === 'https',
  });

  const drain = async (reason: string): Promise<0 | 1> => {
    const started = Date.now();
    options.log({ service: options.service, event: 'DRAIN_START', reason, deadlineMs: deadline });
    let forced = false;
    const watchdog = setTimeout(() => {
      forced = true;
      listening.closeAllConnections();
    }, deadline - 2_000);
    try {
      const claims = (async (): Promise<void> => {
        if (options.stopClaiming === undefined) return;
        try {
          await withTimeout(options.stopClaiming(), Math.max(1_000, deadline - CLOSE_RESERVE_MS));
        } catch (error) {
          forced = true;
          options.log({
            service: options.service,
            event: 'DRAIN_CLAIMS_OVERRUN',
            error: error instanceof Error ? error.message : 'unknown',
          });
        }
      })();
      const requests = (async (): Promise<void> => {
        await schedule.stop();
        const closed = new Promise<void>((resolve) => {
          listening.close(() => resolve());
        });
        // a keep-alive socket becomes idle only when its in-flight answer ends: sweep until the server is closed, so the drain never waits out the keep-alive timeout
        const sweep = setInterval(() => listening.closeIdleConnections(), 50);
        listening.closeIdleConnections();
        try {
          await closed;
        } finally {
          clearInterval(sweep);
        }
      })();
      await Promise.all([claims, requests]);
      await options.closeRuntime();
    } catch (error) {
      forced = true;
      options.log({
        service: options.service,
        event: 'DRAIN_FAILED',
        error: error instanceof Error ? error.name : 'unknown',
      });
    } finally {
      clearTimeout(watchdog);
    }
    const tookMs = Date.now() - started;
    options.log({ service: options.service, event: 'DRAIN_DONE', tookMs, forced });
    return forced || tookMs > deadline ? 1 : 0;
  };

  return {
    port,
    get draining() {
      return draining;
    },
    shutdown(reason) {
      draining = true;
      finished ??= drain(reason);
      return finished;
    },
  };
}

/** Wires SIGTERM and SIGINT to the drain and ends the process with its code. The hard stop at the deadline is the last line: a hung close cannot outlive it. */
export function endProcessOnSignals(server: ManagedServer, deadlineMs: number = DRAIN_DEADLINE_MS): void {
  const stop = (signal: string): void => {
    // NOT unref'd: it is what keeps the process alive and ends it with 1 when a close never returns (an unref'd timer lets an empty event loop exit 0 on an undrained process).
    setTimeout(() => process.exit(1), deadlineMs);
    void server.shutdown(signal).then((code) => {
      process.exit(code);
    });
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}
