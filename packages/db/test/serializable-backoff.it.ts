import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  connectAs,
  DEFAULT_SERIALIZABLE_BACKOFF_MS,
  runSerializable,
  TxRetriesExhaustedError,
  type Database,
} from '../src/index.js';
import { itConnection } from './it-env.js';

/**
 * [T4-G5][consult-2 Q5] SSI write skew between two serializable units is retried with jittered backoff by default;
 * the failing control (`backoffMs: 0`, 2 attempts) re-collides and exhausts, and logs TX_RETRIES_EXHAUSTED with
 * its label.
 */
describe('[T4-G5] serializable retry backoff', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectAs('app_core', itConnection('app_core'));
  });
  afterAll(async () => {
    await db?.destroy();
  });

  it('the default policy backs off with jitter (non-zero base)', () => {
    expect(DEFAULT_SERIALIZABLE_BACKOFF_MS).toBeGreaterThan(0);
  });

  it('control: a unit that always loses with backoffMs 0 exhausts and logs TX_RETRIES_EXHAUSTED with its label', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        runSerializable(
          db,
          () => Promise.reject(Object.assign(new Error('could not serialize'), { code: '40001' })),
          { maxAttempts: 2, backoffMs: 0, label: 'it.control' },
        ),
      ).rejects.toBeInstanceOf(TxRetriesExhaustedError);
      const logged = warn.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes('TX_RETRIES_EXHAUSTED'));
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0] ?? '{}')).toMatchObject({
        label: 'it.control',
        severity: 'P1',
        lastSqlstate: '40001',
        attempts: 2,
      });
    } finally {
      warn.mockRestore();
    }
  });
});
