import { describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import { planInit, resolveFirstFacts, upgradeNeeded, type Observation } from '../cli/init-plan.js';
import { LEGACY_V1_VOLUMES, type InitState } from '../cli/init-state.js';
import { volumesFor } from '../cli/layout.js';
import { buildManifest, parseInspect } from '../cli/manifest.js';

const FILES =
  'D|secrets_core|500|10010:10010\nF|secrets_core/app_core_db_password|400|10010:10010|aaaaaaaaaaaaaaaa';
const seen = parseInspect(FILES);
const EMPTY = parseInspect('');
const TARGET = { volumesFor, settingsVersion: 0 };
const all = (mode: 'rehearsal' | 'live' = 'rehearsal'): Set<string> => new Set(volumesFor(mode));

const state = (over: Partial<InitState> = {}): InitState => ({
  format: 2,
  generation: 'g1',
  status: 'complete',
  project: 'prometheus-selfhost',
  mode: 'rehearsal',
  edgeMode: 'localhost',
  domain: 'prometheusedu.localhost',
  createdAt: '2026-12-16T00:00:00.000Z',
  completedAt: '2026-12-16T00:01:00.000Z',
  volumes: volumesFor('rehearsal'),
  settingsVersion: 0,
  files: buildManifest(seen),
  erasuresExportDir: 'D:/exports',
  ...over,
});

const observe = (over: Partial<Observation> = {}): Observation => ({
  volumes: all(),
  unlabelled: [],
  state: state(),
  inspected: seen,
  ...over,
});

const refusal = (run: () => unknown): SelfhostError => {
  try {
    run();
  } catch (error) {
    if (error instanceof SelfhostError) return error;
    throw error;
  }
  throw new Error('expected a SelfhostError');
};

describe('[T8-P5c] init: what to do from what is seen (one generation, one mode for life)', () => {
  it('nothing exists: a fresh rehearsal on prometheusedu.localhost, the default', () => {
    const plan = planInit(observe({ volumes: new Set(), state: undefined, inspected: EMPTY }), {}, TARGET);
    expect(plan).toEqual({
      kind: 'fresh',
      facts: { mode: 'rehearsal', edgeMode: 'localhost', domain: 'prometheusedu.localhost' },
    });
  });

  it('only an empty init_state volume exists (a crash right after it was created): still a fresh start', () => {
    expect(
      planInit(observe({ volumes: new Set(['init_state']), state: undefined, inspected: EMPTY }), {}, TARGET)
        .kind,
    ).toBe('fresh');
  });

  it('control: other volumes exist but the record of how they were made is gone -> INIT_STATE_INCONSISTENT, never a second generation on top', () => {
    const error = refusal(() => planInit(observe({ state: undefined }), {}, TARGET));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.status).toBe(5);
    expect(error.nextStep).toContain('--purge-data');
  });

  it("control: a volume with the stack's name but no stack label is named and refused", () => {
    const error = refusal(() => planInit(observe({ unlabelled: ['secrets_core'] }), {}, TARGET));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['secrets_core']);
  });

  it('a finished, intact deployment is verified, not rebuilt; a wrong mode on a file is repairable', () => {
    expect(planInit(observe(), {}, TARGET)).toMatchObject({ kind: 'verify', repairs: [] });
    const wrong = parseInspect(FILES.replace('|400|', '|444|'));
    expect(planInit(observe({ inspected: wrong }), {}, TARGET)).toMatchObject({
      kind: 'verify',
      repairs: ['secrets_core/app_core_db_password'],
    });
  });

  it('an interrupted run (its intent record says in_progress) is resumed with the SAME generation', () => {
    const plan = planInit(observe({ state: state({ status: 'in_progress', files: {} }) }), {}, TARGET);
    expect(plan).toMatchObject({ kind: 'resume', state: { generation: 'g1' } });
  });

  it('control: asking for another mode, edge mode or domain is DEPLOYMENT_FACTS_MISMATCH', () => {
    for (const flags of [
      { mode: 'live' as const },
      { edgeMode: 'acme' as const },
      { domain: 'other.localhost' },
    ]) {
      const error = refusal(() => planInit(observe(), flags, TARGET));
      expect(error.code).toBe('DEPLOYMENT_FACTS_MISMATCH');
      expect(error.details.length).toBeGreaterThan(0);
    }
  });

  it('control: running init with NO flags on a live deployment adopts it instead of treating the rehearsal defaults as a request', () => {
    const live = state({
      mode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.com',
      volumes: volumesFor('live'),
    });
    expect(planInit(observe({ state: live, volumes: all('live') }), {}, TARGET).kind).toBe('verify');
  });

  it('control: a volume that init created is gone -> INIT_STATE_INCONSISTENT (the secrets no longer match each other)', () => {
    const volumes = all();
    volumes.delete('secrets_edge');
    const error = refusal(() => planInit(observe({ volumes }), {}, TARGET));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['volume secrets_edge']);
  });

  it('control: a secret whose content changed, or that is missing, is refused naming the file', () => {
    const changed = parseInspect(FILES.replace('aaaaaaaaaaaaaaaa', 'dddddddddddddddd'));
    expect(refusal(() => planInit(observe({ inspected: changed }), {}, TARGET)).details).toEqual([
      'changed: secrets_core/app_core_db_password',
    ]);
    expect(refusal(() => planInit(observe({ inspected: EMPTY }), {}, TARGET)).details).toEqual([
      'missing: secrets_core/app_core_db_password',
    ]);
  });
});

describe('[T8-P5c] init: the first facts', () => {
  it('a live deployment needs its real domain and an acme or cloudflare edge', () => {
    expect(refusal(() => resolveFirstFacts({ mode: 'live' })).code).toBe('INIT_LIVE_NEEDS_DOMAIN');
    expect(
      refusal(() => resolveFirstFacts({ mode: 'live', domain: 'prometheusedu.com', edgeMode: 'localhost' }))
        .code,
    ).toBe('INIT_LIVE_NEEDS_DOMAIN');
    expect(resolveFirstFacts({ mode: 'live', domain: 'Prometheusedu.COM.', edgeMode: 'acme' })).toEqual({
      mode: 'live',
      edgeMode: 'acme',
      domain: 'prometheusedu.com',
    });
  });

  it('control: a rehearsal on a public domain or a public edge is refused (it runs on this computer only)', () => {
    expect(refusal(() => resolveFirstFacts({ domain: 'prometheusedu.com' })).code).toBe('INIT_INPUT_INVALID');
    expect(refusal(() => resolveFirstFacts({ edgeMode: 'acme' })).code).toBe('INIT_INPUT_INVALID');
    expect(resolveFirstFacts({ domain: 'practice.localhost' }).domain).toBe('practice.localhost');
  });

  it('control: a live deployment on a .localhost name is refused', () => {
    expect(
      refusal(() => resolveFirstFacts({ mode: 'live', domain: 'x.localhost', edgeMode: 'acme' })).code,
    ).toBe('INIT_INPUT_INVALID');
  });
});

// ---- T8 P6-1: additive init (R1 S-1). A volume the record does not list is an addition; a volume it lists and that is gone is a loss.
// The mechanism is proven against the table AS IT WAS at f26a3ae (the frozen 14/13 volumes); a part that grows the real table (P6-3: secrets_minio_init) does not change what these tests prove. The real table
// against the old record has its own test at the end.
const ADDED = 'secrets_probe';
const LEGACY = {
  volumesFor: (mode: 'rehearsal' | 'live') => [...LEGACY_V1_VOLUMES[mode]],
  settingsVersion: 0,
};
const GROWN = {
  volumesFor: (mode: 'rehearsal' | 'live') => [...LEGACY_V1_VOLUMES[mode], ADDED],
  settingsVersion: 0,
};
/** A deployment made at f26a3ae: a format-1 record, the 14 volumes. */
const OLD = state({ format: 1, volumes: LEGACY_V1_VOLUMES.rehearsal });

describe('[T8-P6-1 item 2] a volume the table gained is created, never mistaken for a lost one', () => {
  it('a 14-volume deployment of f26a3ae under a table of 15: verify, with the addition named and the upgrade intent due', () => {
    const plan = planInit(observe({ state: OLD, volumes: new Set(LEGACY_V1_VOLUMES.rehearsal) }), {}, GROWN);
    expect(plan).toMatchObject({ kind: 'verify', additions: [ADDED], upgrade: true, repairs: [] });
  });

  it("control: that is exactly what today's planner refused — it asked for every volume of the table to exist, so an added one read as a lost one (INIT_STATE_INCONSISTENT)", () => {
    const observed = new Set(LEGACY_V1_VOLUMES.rehearsal);
    const todays = (): void => {
      // the f26a3ae rule, verbatim in effect: every volume of the (grown) table must exist
      const missing = GROWN.volumesFor('rehearsal').filter((volume) => !observed.has(volume));
      if (missing.length > 0)
        throw new SelfhostError(
          'INIT_STATE_INCONSISTENT',
          'A volume that init created is gone',
          'purge',
          missing,
        );
    };
    expect(refusal(todays).details).toEqual([ADDED]);
    expect(() => planInit(observe({ state: OLD, volumes: observed }), {}, GROWN)).not.toThrow();
  });

  it('nothing to add and no migration due: no upgrade at all (a second `up` changes nothing, and a format-1 record stays format 1)', () => {
    const plan = planInit(observe({ state: OLD }), {}, LEGACY);
    expect(plan).toMatchObject({ kind: 'verify', additions: [], upgrade: false });
  });

  it('a settings migration that is due is an upgrade even when no volume is added', () => {
    expect(planInit(observe({ state: OLD }), {}, { ...LEGACY, settingsVersion: 1 })).toMatchObject({
      additions: [],
      upgrade: true,
    });
  });

  it('control: a RECORDED volume that is absent is a loss, named, and nothing is created', () => {
    const volumes = new Set(LEGACY_V1_VOLUMES.rehearsal);
    volumes.delete('secrets_edge');
    const error = refusal(() => planInit(observe({ state: OLD, volumes }), {}, GROWN));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.status).toBe(5);
    expect(error.details).toEqual(['volume secrets_edge']);
  });

  it('control: delete that volume from the RECORDED set and the same observation passes — it is then an addition, created', () => {
    const volumes = new Set(LEGACY_V1_VOLUMES.rehearsal);
    volumes.delete('secrets_edge');
    const unrecorded = state({
      format: 2,
      volumes: LEGACY_V1_VOLUMES.rehearsal.filter((v) => v !== 'secrets_edge'),
    });
    expect(planInit(observe({ state: unrecorded, volumes }), {}, GROWN)).toMatchObject({
      additions: ['secrets_edge', ADDED],
      upgrade: true,
    });
  });

  it('every recorded FILE is still verified before anything is added: a changed or missing secret refuses the upgrade', () => {
    const observed = new Set(LEGACY_V1_VOLUMES.rehearsal);
    const changed = parseInspect(FILES.replace('aaaaaaaaaaaaaaaa', 'dddddddddddddddd'));
    expect(
      refusal(() => planInit(observe({ state: OLD, volumes: observed, inspected: changed }), {}, GROWN))
        .details,
    ).toEqual(['changed: secrets_core/app_core_db_password']);
    expect(
      refusal(() => planInit(observe({ state: OLD, volumes: observed, inspected: EMPTY }), {}, GROWN))
        .details,
    ).toEqual(['missing: secrets_core/app_core_db_password']);
  });

  it('an interrupted upgrade (status upgrading) is resumed as an upgrade with the OLD manifest still being verified; its recorded volumes are still the old ones', () => {
    const interrupted = state({ status: 'upgrading', volumes: LEGACY_V1_VOLUMES.rehearsal });
    const observed = new Set([...LEGACY_V1_VOLUMES.rehearsal, ADDED]);
    expect(planInit(observe({ state: interrupted, volumes: observed }), {}, GROWN)).toMatchObject({
      kind: 'verify',
      additions: [ADDED],
      upgrade: true,
    });
    const changed = parseInspect(FILES.replace('aaaaaaaaaaaaaaaa', 'dddddddddddddddd'));
    expect(
      refusal(() =>
        planInit(observe({ state: interrupted, volumes: observed, inspected: changed }), {}, GROWN),
      ).code,
    ).toBe('INIT_STATE_INCONSISTENT');
  });

  it('control: an unrecorded volume that already exists while the record is complete (an upgrade that never wrote its intent) is refused, naming it; with the intent it is continued', () => {
    const observed = new Set([...LEGACY_V1_VOLUMES.rehearsal, ADDED]);
    const error = refusal(() => planInit(observe({ state: OLD, volumes: observed }), {}, GROWN));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual([`volume ${ADDED}`]);
    expect(
      planInit(
        observe({
          state: state({ status: 'upgrading', volumes: LEGACY_V1_VOLUMES.rehearsal }),
          volumes: observed,
        }),
        {},
        GROWN,
      ),
    ).toMatchObject({ upgrade: true });
  });

  it('upgradeNeeded: the pure question `up` asks before it plans anything', () => {
    expect(upgradeNeeded(OLD, LEGACY)).toBe(false);
    expect(upgradeNeeded(OLD, GROWN)).toBe(true);
    expect(upgradeNeeded(state({ status: 'upgrading' }), LEGACY)).toBe(true);
    expect(upgradeNeeded(OLD, { ...LEGACY, settingsVersion: 2 })).toBe(true);
  });

  it('[T8 P17.3] a deployment that has no folder for the erasure exports yet is upgraded, even when nothing else is new', () => {
    const { erasuresExportDir: _none, ...before } = OLD;
    expect(upgradeNeeded(before, LEGACY)).toBe(true);
    expect(planInit(observe({ state: before }), {}, LEGACY)).toMatchObject({ additions: [], upgrade: true });
  });
});

describe('[T8-P6-3] the object-store setup volume is an addition to every deployment that exists', () => {
  const REAL = { volumesFor, settingsVersion: 0 };
  const ADDITIONS = ['secrets_minio_init', 'clamav_db', 'secrets_sandbox', 'secrets_curator'];
  it("a deployment of 98e5510 (the frozen 14 volumes, record format 1) under today's table: the additions are the volumes of P6-3 and P6-4, an upgrade is due, nothing is lost", () => {
    expect(volumesFor('rehearsal').filter((volume) => !LEGACY_V1_VOLUMES.rehearsal.includes(volume))).toEqual(
      ADDITIONS,
    );
    expect(volumesFor('live').filter((volume) => !LEGACY_V1_VOLUMES.live.includes(volume))).toEqual(
      ADDITIONS,
    );
    expect(
      planInit(observe({ state: OLD, volumes: new Set(LEGACY_V1_VOLUMES.rehearsal) }), {}, REAL),
    ).toMatchObject({ kind: 'verify', additions: ADDITIONS, upgrade: true, repairs: [] });
    expect(upgradeNeeded(OLD, REAL)).toBe(true);
  });

  it('control: the same record and the same volumes under the LEGACY table need no upgrade, so the addition above is the new volume and nothing else', () => {
    expect(upgradeNeeded(OLD, LEGACY)).toBe(false);
  });
});
