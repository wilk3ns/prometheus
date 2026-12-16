import { ConfigError } from '@prometheus/config';
import { SecretAccessError, SecretsLocationUnavailableError } from '@prometheus/infra-adapters/file-secrets';
import { SecretNotFoundError } from '@prometheus/infra-ports';
import { afterEach, describe, expect, it } from 'vitest';
import { describeBootFailure } from '../src/serve/entry.js';
import { startManagedServer, type ManagedServer } from '../src/serve/lifecycle.js';

/**
 * [ADR-S-T8-03] `/readyz` and the drain, in process (the real-SIGTERM proof is `serve-drain.test.ts`, Linux). Readiness is 200 only while every check passes and the process is not draining; the answer
 * names the failing checks and never their errors. The drain stops the jobs after their run in flight, closes the runtime last, and is idempotent.
 */
const started: ManagedServer[] = [];
afterEach(async () => {
  for (const s of started.splice(0)) await s.shutdown('test-cleanup');
});

const boot = async (over: Partial<Parameters<typeof startManagedServer>[0]> = {}) => {
  const events: string[] = [];
  const server = await startManagedServer({
    service: 'unit',
    fetch: () => new Response('app'),
    port: 0,
    hostname: '127.0.0.1',
    checks: [],
    jobs: [],
    closeRuntime: () => {
      events.push('runtime-closed');
      return Promise.resolve();
    },
    log: () => undefined,
    drainDeadlineMs: 10_000,
    ...over,
  });
  started.push(server);
  return { server, events, url: (p: string) => `http://127.0.0.1:${server.port}${p}` };
};

describe('[ADR-S-T8-03] /readyz', () => {
  it('200 ready when every check passes; the app answers every other path', async () => {
    const { url } = await boot({ checks: [{ name: 'database', check: () => Promise.resolve() }] });
    const ready = await fetch(url('/readyz'));
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: 'ready', service: 'unit' });
    expect(await (await fetch(url('/anything'))).text()).toBe('app');
  });

  it('503 unready names the failing checks (sorted) and never their error text; a check that hangs fails by timeout', async () => {
    const { url } = await boot({
      checks: [
        {
          name: 'valkey',
          check: () => Promise.reject(new Error('rediss://:secret-pw@valkey ECONNREFUSED')),
        },
        { name: 'database', check: () => new Promise<void>(() => undefined) },
        { name: 'engine', check: () => Promise.resolve() },
      ],
    });
    const res = await fetch(url('/readyz'));
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ status: 'unready', failed: ['database', 'valkey'] });
    expect(text).not.toContain('secret-pw');
  }, 15_000);

  it('503 draining the moment the drain starts, while the server still answers; POST /readyz is the app, not readiness', async () => {
    const { server, url } = await boot();
    expect((await fetch(url('/readyz'))).status).toBe(200);
    expect(await (await fetch(url('/readyz'), { method: 'POST' })).text()).toBe('app');
    const done = server.shutdown('test');
    expect(server.draining).toBe(true);
    await done;
  });
});

describe('[ADR-S-T8-03] drain', () => {
  it('stops the schedule, waits for the run in flight, closes the runtime last, exits 0 and is idempotent', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const { server } = await boot({
      jobs: [
        {
          name: 'tick',
          intervalMs: 20,
          run: () => {
            order.push('run-start');
            return new Promise<void>((resolve) => {
              release = () => {
                order.push('run-end');
                resolve();
              };
            });
          },
          onError: () => undefined,
        },
      ],
      closeRuntime: () => {
        order.push('runtime-closed');
        return Promise.resolve();
      },
    });
    await new Promise((r) => setTimeout(r, 80));
    const first = server.shutdown('a');
    const second = server.shutdown('b');
    expect(second).toBe(first);
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(['run-start']);
    release();
    expect(await first).toBe(0);
    expect(order).toEqual(['run-start', 'run-end', 'runtime-closed']);
  });

  it('a failing runtime close is reported by the exit code (1), not swallowed', async () => {
    const { server } = await boot({
      closeRuntime: () => Promise.reject(new Error('pool.end failed')),
    });
    expect(await server.shutdown('test')).toBe(1);
  });

  it('a job that throws keeps its schedule and reports to onError', async () => {
    const errors: unknown[] = [];
    let runs = 0;
    const { server } = await boot({
      jobs: [
        {
          name: 'flaky',
          intervalMs: 10,
          run: () => {
            runs += 1;
            return Promise.reject(new Error('boom'));
          },
          onError: (e) => errors.push(e),
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 120));
    await server.shutdown('test');
    expect(runs).toBeGreaterThan(1);
    expect(errors.length).toBe(runs);
  });
});

describe('[ADR-S-T8-03] boot failures', () => {
  it('a configuration or secret-access refusal exits 2 with its codes; a missing secret exits 2; anything else is a crash (1)', () => {
    const cfg = describeBootFailure(
      'core',
      new ConfigError(['X: bad'], ['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN']),
    );
    expect(cfg.code).toBe(2);
    expect(cfg.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['IMPRINT_REQUIRED_FOR_PUBLIC_DOMAIN'] });
    const access = describeBootFailure(
      'core',
      new SecretAccessError('SECRET_MODE_INSECURE', 'jwt_es256_private_jwk'),
    );
    expect(access.code).toBe(2);
    expect(access.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['SECRET_MODE_INSECURE'] });
    const missing = describeBootFailure('core', new SecretNotFoundError('stripe_secret_key'));
    expect(missing.code).toBe(2);
    expect(missing.line).toMatchObject({ codes: ['SECRET_MISSING'] });
    const vault = describeBootFailure('core', new SecretsLocationUnavailableError());
    expect(vault.code).toBe(2);
    expect(vault.line).toMatchObject({ event: 'BOOT_REFUSED', codes: ['SECRETS_KEY_VAULT_UNAVAILABLE'] });
    const crash = describeBootFailure('core', new Error('connect ECONNREFUSED'));
    expect(crash.code).toBe(1);
    expect(crash.line).toMatchObject({ event: 'BOOT_FAILED' });
  });
});
