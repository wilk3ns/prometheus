import { serve } from '@hono/node-server';
import type { Server } from 'node:http';

/**
 * The life of one HTTP process (ADR-S-T8-03 `/readyz`, drain). Dev and production entries share it, so what the SIGTERM test proves is what runs in the image.
 *
 *   /healthz  liveness: answered by the app itself, never by this module.
 *   /readyz   readiness: 200 only while the process is not draining and every check passes (database, Valkey, the engine launched); 503 with the names of the failing checks otherwise.
 *             Answered here, before the app, so no route table can shadow it and a draining process stops attracting traffic at once.
 *   drain     SIGTERM / SIGINT: readiness turns 503, the background jobs stop and finish the run they are in, the server stops accepting and lets in-flight requests finish, then the runtime
 *             closes and the process ends with 0. All of it inside {@link DRAIN_DEADLINE_MS}: a drain that overruns is forced and ends with 1 (a supervisor that waits longer than the deadline never sees it).
 */
export const DRAIN_DEADLINE_MS = 20_000;
/** One readiness check may take this long before it counts as failed (a probe must never hang the supervisor's own timeout). */
export const READINESS_CHECK_TIMEOUT_MS = 2_000;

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

export interface ManagedServerOptions {
  readonly service: string;
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly port: number;
  /** `127.0.0.1` for the dev entries; the production entries bind the container interface (the compose file never publishes it: only the edge is published). */
  readonly hostname: string;
  readonly checks: readonly ReadinessCheck[];
  readonly jobs: readonly BackgroundJob[];
  /** Closes everything the runtime opened (pools, engine, Valkey). */
  readonly closeRuntime: () => Promise<void>;
  readonly log: (event: Record<string, unknown>) => void;
  /** Overridable for tests only. */
  readonly drainDeadlineMs?: number;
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

class JobRunner {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | undefined;
  constructor(private readonly job: BackgroundJob) {}

  start(): void {
    if (this.job.intervalMs <= 0) return;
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

export async function startManagedServer(options: ManagedServerOptions): Promise<ManagedServer> {
  const deadline = options.drainDeadlineMs ?? DRAIN_DEADLINE_MS;
  let draining = false;
  let finished: Promise<0 | 1> | undefined;

  const readiness = async (): Promise<Response> => {
    if (draining) return Response.json({ status: 'draining' }, { status: 503 });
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
      ? Response.json({ status: 'ready', service: options.service })
      : Response.json({ status: 'unready', failed: failed.sort() }, { status: 503 });
  };

  const fetch = (request: Request): Response | Promise<Response> => {
    const { pathname } = new URL(request.url);
    return pathname === '/readyz' && request.method === 'GET' ? readiness() : options.fetch(request);
  };

  let http: Server | undefined;
  const port = await new Promise<number>((resolve, reject) => {
    const s = serve({ fetch, port: options.port, hostname: options.hostname }, (info) => {
      resolve(info.port);
    }) as Server;
    s.once('error', reject);
    http = s;
  });
  const listening = http;
  if (listening === undefined) throw new Error('unreachable: the server exists once it listens');

  const runners = options.jobs.map((j) => new JobRunner(j));
  for (const r of runners) r.start();
  options.log({ service: options.service, event: 'LISTENING', port, hostname: options.hostname });

  const drain = async (reason: string): Promise<0 | 1> => {
    const started = Date.now();
    options.log({ service: options.service, event: 'DRAIN_START', reason, deadlineMs: deadline });
    let forced = false;
    const watchdog = setTimeout(() => {
      forced = true;
      listening.closeAllConnections();
    }, deadline - 2_000);
    try {
      await Promise.all(runners.map((r) => r.stop()));
      const closed = new Promise<void>((resolve) => {
        listening.close(() => resolve());
      });
      listening.closeIdleConnections();
      await closed;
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
