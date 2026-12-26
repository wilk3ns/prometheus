import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProdCuratorConfig } from '@prometheus/config';
import type { BlobStorePort, SecretsPort } from '@prometheus/infra-ports';
import {
  BOOT_PROBE_KEY,
  curatorSecretNames,
  openProdRuntime,
  proveSnapshotStore,
} from '../src/composition/prod.js';
import { proveEgressIsolation } from '../src/composition/egress.js';
import type { GuardOutcome, IsolationProbes } from '../src/ops/egress-isolation.js';
import { Heartbeat, HEARTBEAT_PATH } from '../src/ops/heartbeat.js';
import {
  SERVE_LOOPS,
  serveLoops,
  serveRequestLoops,
  type ServeLoop,
  type ServeLoopName,
} from '../src/ops/serve-loops.js';

/** [T8 P6-5][C171] the curator's production composition: its secret allow-list, the boot proof of the snapshot store, and the heartbeat of a process without a listener. */
const work = mkdtempSync(join(tmpdir(), 'curator-beat-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const config = (
  mode: 'live' | 'replay',
  profile: ProdCuratorConfig['profile'] = 'self-hosted',
): ProdCuratorConfig => ({ profile, ai: { mode } }) as unknown as ProdCuratorConfig;

describe('the secret allow-list', () => {
  it('is the curator database login, Valkey, its own object-store key, and the model keys only in live', () => {
    expect(curatorSecretNames(config('replay'))).toEqual([
      'wiki_writer_db_password',
      'valkey_password',
      's3_curator_secret_access_key',
    ]);
    expect(curatorSecretNames(config('live')).slice(3)).toEqual(['openai_api_key', 'gemini_api_key']);
  });

  it('[ADR-S-T8-09] azure: no object-store key at all (the snapshot account is asked with the managed identity)', () => {
    expect(curatorSecretNames(config('replay', 'azure'))).toEqual([
      'wiki_writer_db_password',
      'valkey_password',
    ]);
  });

  it('names no secret of the core, the ops-api or the database administrator', () => {
    for (const name of curatorSecretNames(config('live')))
      expect(name).not.toMatch(/pg_admin|app_core|ops_api|s3_secret_access_key$|s3_ops_read|jwt|stripe/);
  });
});

describe('the boot proof of the snapshot store', () => {
  const store = (held: boolean, calls: string[]): BlobStorePort => ({
    bucket: 'wiki-snapshots',
    putIfAbsent: (key) => {
      calls.push(`put ${key}`);
      return Promise.resolve('EXISTS');
    },
    get: (key) => {
      calls.push(`get ${key}`);
      return Promise.resolve(held ? new Uint8Array([1]) : undefined);
    },
    listKeys: () => Promise.reject(new Error('the curator user may not list')),
  });

  it('puts and gets the one probe object, and never lists', async () => {
    const calls: string[] = [];
    await proveSnapshotStore(store(true, calls));
    expect(calls).toEqual([`put ${BOOT_PROBE_KEY}`, `get ${BOOT_PROBE_KEY}`]);
  });

  it('CONTROL: a store that does not return the object fails the boot', async () => {
    await expect(proveSnapshotStore(store(false, []))).rejects.toThrow(/did not return/);
  });
});

describe('[R2 M-3] no process of the curator opens anything without a proof of its egress isolation', () => {
  it('[ADR-S-T8-16] azure starts on dropped canaries and is refused when one answers', async () => {
    const azure = { profile: 'azure', egressDenyCanaries: [] } as const;
    const stop = new AbortController();
    const watch = { signal: stop.signal, onBreach: () => undefined };
    const probes = (guard: GuardOutcome): IsolationProbes => ({
      target: 'a deny canary',
      guard: () => Promise.resolve(guard),
      network: () => true,
    });
    await expect(proveEgressIsolation(azure, watch, probes('DROPPED'))).resolves.toBeDefined();
    await expect(proveEgressIsolation(azure, watch, probes('CONNECTED'))).rejects.toMatchObject({
      codes: ['EGRESS_RULES_MISSING'],
    });
    stop.abort();
  });

  it('CONTROL at compile time: an entry that brings no proof does not compile', () => {
    const forgetful = (secrets: SecretsPort): unknown =>
      // @ts-expect-error the proof is a required argument: remove this line and `pnpm typecheck` names it
      openProdRuntime(config('replay'), secrets, () => Promise.resolve());
    expect(forgetful).toBeTypeOf('function');
  });
});

describe('[ENG-T8 P17.3-A] both processes of the curator ask the database about its marker and about a restore', () => {
  const asks = (source: string): boolean =>
    /openProdRuntime\(\s*config,\s*secrets,\s*nonCoreBootChecks\(config\.deployment\.vendorMode\),\s*egress,?\s*\)/.test(
      source,
    );

  it.each(['curator-server-prod.ts', 'seed-prod.ts'])('%s', (file) => {
    expect(asks(readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8'))).toBe(true);
  });

  it('CONTROL: the call before P17.3-A, with the marker check alone, fails', () => {
    expect(
      asks('openProdRuntime(config, secrets, deploymentMarkerCheck(config.deployment.vendorMode), egress)'),
    ).toBe(false);
  });
});

describe('the heartbeat', () => {
  it('is written only after every loop has passed since the last write', () => {
    const path = join(work, 'a');
    const beat = new Heartbeat(path, SERVE_LOOPS);
    beat.passed('inbox');
    beat.passed('inbox');
    expect(existsSync(path)).toBe(false);
    beat.passed('runs');
    expect(existsSync(path)).toBe(false);
    beat.passed('verify');
    expect(existsSync(path)).toBe(true);
    rmSync(path);
    beat.passed('runs');
    expect(existsSync(path), 'one loop alone never beats again').toBe(false);
  });

  it('clear removes a file left by an earlier run, and tolerates none', () => {
    const path = join(work, 'b');
    writeFileSync(path, 'stale');
    const beat = new Heartbeat(path, SERVE_LOOPS);
    beat.clear();
    beat.clear();
    expect(existsSync(path)).toBe(false);
  });

  it('a loop reports only its successful passes to the serve loops observer', async () => {
    const stop = new AbortController();
    const passed: ServeLoopName[] = [];
    let inboxPasses = 0;
    await serveRequestLoops({
      loops: {
        inbox: {
          pass: () => {
            inboxPasses += 1;
            if (inboxPasses === 3) stop.abort();
            return Promise.reject(new Error('database gone'));
          },
          intervalMs: 1,
        },
        runs: passing,
        verify: passing,
      },
      settled: () => Promise.resolve(),
      signal: stop.signal,
      onPass: (loop) => passed.push(loop),
      log: () => undefined,
    });
    expect(new Set(passed)).toEqual(new Set(['runs', 'verify']));
  });

  const passing: ServeLoop = { pass: () => Promise.resolve(), intervalMs: 1 };
  const script = readFileSync(
    fileURLToPath(new URL('../../../deploy/images/heartbeat-check.mjs', import.meta.url)),
    'utf8',
  );
  const MAX_AGE = 'MAX_AGE_MS = 120_000';

  it('the image health script reads the path the process writes', () => {
    expect(script).toContain(`'${HEARTBEAT_PATH}'`);
  });

  it('[ENG-T8 P17.2b] the file may be as old as three passes of the slowest loop before the container counts as unhealthy', () => {
    const maxAgeMs = Number(/MAX_AGE_MS = ([\d_]+);/.exec(script)?.[1]?.replaceAll('_', ''));
    const none = { tick: () => Promise.resolve(), poll: () => Promise.resolve() };
    const loops = serveLoops({ processor: none, executor: none, verify: none });
    const slowest = Math.max(...SERVE_LOOPS.map((name) => loops[name].intervalMs));
    expect(slowest).toBe(10_000);
    expect(maxAgeMs).toBeGreaterThanOrEqual(3 * slowest);
  });

  /** Serves for `ms` with the given verify loop and asks the image's health script about the file at the end (its own text, over a file and an age of this test). */
  async function healthAfter(verify: ServeLoop, name: string, ms: number): Promise<number | null> {
    const path = join(work, name);
    const check = join(work, `${name}.mjs`);
    expect(script).toContain(MAX_AGE);
    writeFileSync(
      check,
      script.replace(`'${HEARTBEAT_PATH}'`, JSON.stringify(path)).replace(MAX_AGE, 'MAX_AGE_MS = 1_500'),
    );
    const beat = new Heartbeat(path, SERVE_LOOPS);
    const stop = new AbortController();
    void serveRequestLoops({
      loops: { inbox: passing, runs: passing, verify },
      settled: () => Promise.resolve(),
      signal: stop.signal,
      onPass: (loop) => beat.passed(loop),
      log: () => undefined,
    });
    await new Promise((r) => setTimeout(r, ms));
    expect(existsSync(path)).toBe(true); // it was healthy once: what is judged is the age
    const code = await new Promise<number | null>((resolve) =>
      spawn(process.execPath, [check], { stdio: 'ignore' }).once('exit', resolve),
    );
    stop.abort();
    return code;
  }

  it('[ENG-T8 P17.2b] a verify loop that hangs lets the file age although the other two pass: the health script says unhealthy; CONTROL: while it passes, healthy', async () => {
    let passes = 0;
    const hanging: ServeLoop = {
      pass: () => {
        passes += 1;
        return passes < 3 ? Promise.resolve() : new Promise<void>(() => undefined);
      },
      intervalMs: 1,
    };
    expect(await healthAfter(hanging, 'hanging', 3_000)).toBe(1);
    expect(await healthAfter(passing, 'passing', 3_000)).toBe(0);
  });
});

describe('[ENG-T8 P17.2b] who serves runs what `openRequestServer` opened, and names no loop itself', () => {
  /** The argument of the one `serveRequestLoops({ ... })` call of a source. */
  const servingCall = (source: string): string => {
    const calls = [...source.matchAll(/serveRequestLoops\(\{([\s\S]*?)\n\s*\}\);/g)];
    if (calls.length !== 1) throw new Error(`${String(calls.length)} serving calls`);
    return calls[0]?.[1] ?? '';
  };
  const servesAll = (source: string): boolean => {
    const call = servingCall(source);
    return (
      /\bloops: server\.loops,/.test(call) &&
      SERVE_LOOPS.every((name) => !new RegExp(`['"\\s]${name}['"]?\\s*[:,]`).test(call))
    );
  };

  it.each(['curator-server-prod.ts', 'cli.ts'])('%s', (file) => {
    expect(servesAll(readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8'))).toBe(
      true,
    );
  });

  it('CONTROL: the call of a564f601, which left the verification out, fails', () => {
    expect(
      servesAll(`  await serveRequestLoops({
    inbox: server.processor,
    runs: server.executor,
    signal: stop.signal,
    intervalMs: SERVE_INTERVAL_MS,
  });`),
    ).toBe(false);
    expect(
      servesAll(`  await serveRequestLoops({
    loops: { ...server.loops, verify: idle },
    signal: stop.signal,
  });`),
    ).toBe(false);
  });
});
