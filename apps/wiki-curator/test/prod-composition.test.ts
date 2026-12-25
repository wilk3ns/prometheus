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
import { SERVE_LOOPS, serveRequestLoops, type ServeLoopName } from '../src/ops/serve-loops.js';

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

describe('the heartbeat', () => {
  it('is written only after every loop has passed since the last write', () => {
    const path = join(work, 'a');
    const beat = new Heartbeat(path, SERVE_LOOPS);
    beat.passed('inbox');
    beat.passed('inbox');
    expect(existsSync(path)).toBe(false);
    beat.passed('runs');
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
      inbox: {
        tick: () => {
          inboxPasses += 1;
          if (inboxPasses === 3) stop.abort();
          return Promise.reject(new Error('database gone'));
        },
      },
      runs: { poll: () => Promise.resolve(), settled: () => Promise.resolve() },
      signal: stop.signal,
      intervalMs: 1,
      onPass: (loop) => passed.push(loop),
      log: () => undefined,
    });
    expect(new Set(passed)).toEqual(new Set(['runs']));
  });

  it('the image health script reads the path the process writes', () => {
    const script = readFileSync(
      fileURLToPath(new URL('../../../deploy/images/heartbeat-check.mjs', import.meta.url)),
      'utf8',
    );
    expect(script).toContain(`'${HEARTBEAT_PATH}'`);
  });
});
