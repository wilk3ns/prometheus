import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import { restoreCheck } from '@prometheus/boot';
import type { Database } from '@prometheus/db';
import { decodeErasures, erasuresFileName, type ErasuresPayload } from '@prometheus/erasures-export';
import {
  ErasuresExportRefusedError,
  erasuresExportsOf,
  type ErasuresExportStorePort,
} from '@prometheus/infra-ports';
import { ErasuresExporter } from '../src/modules/compliance/index.js';
import { AUTO_RESOLVABLE_CATEGORIES } from '../src/modules/ops/app/incident.js';
import type { Incident, IncidentSinkPort } from '../src/modules/ops/index.js';
import { OnceClaims } from './support/job-claims.js';

/** [ENG-T8 P17.3][ADR-S-T8-08][GDPR Art. 17] the daily export of the erasure ledger as a job of the core, and the page when it is late. */
const NOW = new Date('2027-01-12T12:00:00.700Z');
const PASSPHRASE = 'p'.repeat(43);
const PAYLOAD: ErasuresPayload = {
  ledger: [
    {
      kind: 'ACCOUNT',
      subjectId: '00000000-0000-4000-8000-000000000001',
      erasedAt: '2027-01-11 10:00:00.123456+00',
    },
  ],
  pending: [],
};

class MemoryStore implements ErasuresExportStorePort {
  readonly files = new Map<string, Uint8Array>();
  /** What every call answers instead, while it is set. */
  broken: Error | undefined;
  private async up(): Promise<void> {
    await Promise.resolve();
    if (this.broken !== undefined) throw this.broken;
  }
  async put(name: string, bytes: Uint8Array): Promise<void> {
    await this.up();
    if (this.files.has(name)) throw new ErasuresExportRefusedError('ERASURES_EXPORT_EXISTS', name);
    this.files.set(name, bytes);
  }
  async list() {
    await this.up();
    return erasuresExportsOf(this.files.keys());
  }
  async get(name: string): Promise<Uint8Array> {
    await this.up();
    const bytes = this.files.get(name);
    if (bytes === undefined) throw new Error('absent');
    return bytes;
  }
}

function exporter(newestHoursOld?: number, composed = true) {
  const store = new MemoryStore();
  const age = (hours: number): string => erasuresFileName(new Date(NOW.getTime() - hours * 3_600_000));
  if (newestHoursOld !== undefined) store.files.set(age(newestHoursOld), new Uint8Array());
  const raised: Incident[] = [];
  const resolved: string[] = [];
  const incidents = {
    raise: (incident: Incident) => Promise.resolve(void raised.push(incident)),
    resolve: (key: string) => Promise.resolve(void resolved.push(key)),
  } as unknown as IncidentSinkPort;
  const clock = { now: NOW };
  const claims = new OnceClaims();
  const job = new ErasuresExporter({
    access: composed ? { store, passphrase: PASSPHRASE } : undefined,
    source: { read: () => Promise.resolve(PAYLOAD) },
    claims,
    incidents,
    now: () => clock.now,
  });
  return { job, store, raised, resolved, clock, claims };
}

describe('[ENG-T8 P17.3] the daily export', () => {
  it('writes one when there is none, which can be read back with the passphrase of the deployment', async () => {
    const e = exporter();
    expect(await e.job.run()).toEqual({ exported: 'erasures-20270112T120000Z.enc' });
    const [name = '', bytes = new Uint8Array()] = [...e.store.files][0] ?? [];
    expect(await decodeErasures(name, bytes, PASSPHRASE)).toEqual(PAYLOAD);
    expect(e.raised).toEqual([]);
  });

  it('writes the next when the newest is over a day old, as the first sweep after a long stop finds it', async () => {
    const e = exporter(25);
    expect(await e.job.run()).toEqual({ exported: 'erasures-20270112T120000Z.enc' });
    expect(e.store.files.size).toBe(2);
    expect(e.raised).toEqual([]);
  });

  it('CONTROL: with one of 23 hours it writes nothing', async () => {
    const e = exporter(23);
    expect(await e.job.run()).toEqual({});
    expect(e.store.files.size).toBe(1);
  });

  it('a replica that does not get the claim writes nothing', async () => {
    const e = exporter(25);
    await e.claims.claim('erasures-export');
    expect(await e.job.run()).toEqual({});
    expect(e.store.files.size).toBe(1);
  });

  it('does nothing without a store (the dev stack)', async () => {
    const e = exporter(undefined, false);
    expect(await e.job.run()).toEqual({});
    expect([...e.raised, ...e.resolved]).toEqual([]);
  });
});

describe('[ENG-T8 P17.3] ERASURES_EXPORT_STALE', () => {
  const failing = async (hours: number | undefined) => {
    const e = exporter(hours);
    await e.job.run().catch(() => undefined);
    return e;
  };

  it('a store that takes no export pages P1 once the newest is over 36 hours old, with no identifier; the job itself fails too', async () => {
    const e = exporter(30);
    e.store.put = () => Promise.reject(new Error('no space'));
    await expect(e.job.run()).rejects.toThrow('no space');
    expect(e.raised).toEqual([]); // CONTROL: 30 hours is late, not stale
    e.clock.now = new Date(NOW.getTime() + 7 * 3_600_000);
    await e.claims.release('erasures-export');
    await expect(e.job.run()).rejects.toThrow('no space');
    expect(e.raised).toEqual([
      {
        priority: 'P1',
        category: 'ERASURES_EXPORT_STALE',
        dedupeKey: 'erasures-export:stale',
        summary: { newest: '2027-01-11T06:00:00.000Z', ageHours: 37 },
      },
    ]);
    await expect(e.job.run()).resolves.toEqual({}); // the claim is held: no second attempt and no second page
    expect(e.raised).toHaveLength(1);
  });

  it('a store that does not answer pages at once when no export was ever seen, and by age when one was', async () => {
    const never = exporter();
    never.store.broken = new Error('not mounted');
    await expect(never.job.run()).rejects.toThrow('not mounted');
    expect(never.raised).toMatchObject([
      { priority: 'P1', category: 'ERASURES_EXPORT_STALE', summary: { newest: null, ageHours: null } },
    ]);
    const seen = await failing(20);
    seen.store.broken = new Error('blip');
    await expect(seen.job.run()).rejects.toThrow('blip');
    expect(seen.raised).toEqual([]);
  });

  it('a fresh export closes the ticket by itself', async () => {
    const e = exporter(40);
    await e.job.run();
    expect(e.raised).toEqual([]);
    expect(e.resolved).toEqual(['erasures-export:stale']);
    expect(AUTO_RESOLVABLE_CATEGORIES.has('ERASURES_EXPORT_STALE')).toBe(true);
  });
});

describe('[ENG-T8 P17.3][R2C2-M-1] a restored database is not served too early', () => {
  /** A database whose `ops.restore_state()` answers `state`; the function itself is asked in t8-restore-window-ddl.it.ts. */
  const answering = (state: string): Database => {
    class AnsweringDriver extends DummyDriver {
      override acquireConnection(): Promise<DatabaseConnection> {
        return Promise.resolve({
          executeQuery: <R>() => Promise.resolve({ rows: [{ state }] as R[] }),
          streamQuery: () => {
            throw new Error('the check streams nothing');
          },
        });
      }
    }
    return new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new AnsweringDriver(),
        createIntrospector: (k) => new PostgresIntrospector(k),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
  };
  const start = async (mode: 'live' | 'rehearsal', state: string) =>
    restoreCheck(mode)(answering(state)).then(
      () => 'STARTS',
      (error: { codes?: readonly string[] }) => error.codes?.join() ?? 'NO_CODE',
    );

  it.each([
    ['live', 'REPLAY_PENDING', 'RESTORE_REPLAY_PENDING'],
    ['rehearsal', 'REPLAY_PENDING', 'RESTORE_REPLAY_PENDING'],
    ['live', 'AWAITING_CONFIRMATION', 'RESTORE_AWAITING_CONFIRMATION'],
    ['rehearsal', 'AWAITING_CONFIRMATION', 'STARTS'],
    ['live', 'NONE', 'STARTS'],
    // an answer this program does not know is no "NONE"
    ['live', 'SOMETHING_NEW', 'NO_CODE'],
  ] as const)('%s with %s: %s', async (mode, state, answer) => {
    expect(await start(mode, state)).toBe(answer);
  });
});
