// T8 P6-1 item 2: `init_state` format 2 records the volume set; format 1 is read as exactly the fourteen volumes of f26a3ae.
import { describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import {
  INIT_STATE_FORMAT,
  LEGACY_V1_VOLUMES,
  parseInitState,
  serialiseInitState,
  type InitState,
} from '../cli/init-state.js';

/** A record exactly as f26a3ae wrote it (no `volumes`, no `settingsVersion`). */
const FORMAT_1 = {
  format: 1,
  generation: 'abc123',
  status: 'complete',
  project: 'prometheus-selfhost',
  mode: 'rehearsal',
  edgeMode: 'localhost',
  domain: 'prometheusedu.localhost',
  createdAt: '2026-12-16T22:32:56.000Z',
  completedAt: '2026-12-16T22:33:10.000Z',
  files: { 'secrets_core/app_core_db_password': 'aaaaaaaaaaaaaaaa', 'pki_public/edge-ca.pem': null },
};
const text = (value: unknown): string => JSON.stringify(value, null, 2);

describe('[T8-P6-1 item 2] reading the records of both formats', () => {
  it('format 1 is read as exactly the 14 volumes of f26a3ae (13 live), settings version 0, and says it was format 1', () => {
    const state = parseInitState(text(FORMAT_1)) as InitState;
    expect(state.format).toBe(1);
    expect(state.volumes).toEqual(LEGACY_V1_VOLUMES.rehearsal);
    expect(state.volumes).toHaveLength(14);
    expect(state.settingsVersion).toBe(0);
    const live = parseInitState(
      text({ ...FORMAT_1, mode: 'live', edgeMode: 'acme', domain: 'prometheusedu.com' }),
    );
    expect(live?.volumes).toHaveLength(13);
    expect(live?.volumes).not.toContain('secrets_mailpit');
  });

  it('an unfinished first run (format 1, in_progress) owns no volume yet: nothing it has not made can be called lost', () => {
    const state = parseInitState(text({ ...FORMAT_1, status: 'in_progress', completedAt: null, files: {} }));
    expect(state?.volumes).toEqual([]);
  });

  it('format 2 round-trips, and anything written is format 2 even when what was read was format 1', () => {
    const read = parseInitState(text(FORMAT_1)) as InitState;
    const written = JSON.parse(serialiseInitState(read)) as { format: number; volumes: string[] };
    expect(written.format).toBe(INIT_STATE_FORMAT);
    expect(written.volumes).toHaveLength(14);
    const again = parseInitState(serialiseInitState(read)) as InitState;
    expect(again).toEqual({ ...read, format: 2 });
    const upgrading = { ...again, status: 'upgrading' as const };
    expect(parseInitState(serialiseInitState(upgrading))?.status).toBe('upgrading');
  });

  it('[T8 P17.3] the folder of the erasure exports round-trips; an earlier record has none, and one that is not a text is not a record', () => {
    const read = parseInitState(text(FORMAT_1)) as InitState;
    expect(read.erasuresExportDir).toBeUndefined();
    const kept = parseInitState(serialiseInitState({ ...read, erasuresExportDir: 'D:/exports' }));
    expect(kept?.erasuresExportDir).toBe('D:/exports');
    expect(() => parseInitState(text({ ...FORMAT_1, erasuresExportDir: 7 }))).toThrow(
      /not a valid init state/,
    );
  });

  it('control: a format-1 record cannot say "upgrading" (only a format-2 program writes that), and a format-2 record without its volume set is not a record', () => {
    expect(() => parseInitState(text({ ...FORMAT_1, status: 'upgrading' }))).toThrow(
      /not a valid init state/,
    );
    expect(() => parseInitState(text({ ...FORMAT_1, format: 2 }))).toThrow(/not a valid init state/);
    expect(() => parseInitState(text({ ...FORMAT_1, format: 2, volumes: [1], settingsVersion: 0 }))).toThrow(
      /not a valid init state/,
    );
  });

  it('control: a record of a NEWER format is refused in plain words, and changes nothing (INIT_STATE_UNSUPPORTED)', () => {
    let caught: unknown;
    try {
      parseInitState(text({ ...FORMAT_1, format: 3 }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SelfhostError);
    expect((caught as SelfhostError).code).toBe('INIT_STATE_UNSUPPORTED');
    expect((caught as SelfhostError).status).toBe(3);
    expect((caught as SelfhostError).sentence).toContain('newer version');
    expect((caught as SelfhostError).nextStep).toContain('Nothing was changed');
  });
});
