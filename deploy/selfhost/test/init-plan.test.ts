import { describe, expect, it } from 'vitest';
import { SelfhostError } from '../cli/errors.js';
import { planInit, resolveFirstFacts, type Observation } from '../cli/init-plan.js';
import type { InitState } from '../cli/init-state.js';
import { volumesFor } from '../cli/layout.js';
import { buildManifest, parseInspect } from '../cli/manifest.js';

const FILES =
  'D|secrets_core|500|10010:10010\nF|secrets_core/app_core_db_password|400|10010:10010|aaaaaaaaaaaaaaaa';
const seen = parseInspect(FILES);
const EMPTY = parseInspect('');
const all = (mode: 'rehearsal' | 'live' = 'rehearsal'): Set<string> => new Set(volumesFor(mode));

const state = (over: Partial<InitState> = {}): InitState => ({
  format: 1,
  generation: 'g1',
  status: 'complete',
  project: 'prometheus-selfhost',
  mode: 'rehearsal',
  edgeMode: 'localhost',
  domain: 'prometheusedu.localhost',
  createdAt: '2026-12-16T00:00:00.000Z',
  completedAt: '2026-12-16T00:01:00.000Z',
  files: buildManifest(seen),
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
    const plan = planInit(
      observe({ volumes: new Set(), state: undefined, inspected: EMPTY }),
      {},
      volumesFor,
    );
    expect(plan).toEqual({
      kind: 'fresh',
      facts: { mode: 'rehearsal', edgeMode: 'localhost', domain: 'prometheusedu.localhost' },
    });
  });

  it('only an empty init_state volume exists (a crash right after it was created): still a fresh start', () => {
    expect(
      planInit(
        observe({ volumes: new Set(['init_state']), state: undefined, inspected: EMPTY }),
        {},
        volumesFor,
      ).kind,
    ).toBe('fresh');
  });

  it('control: other volumes exist but the record of how they were made is gone -> INIT_STATE_INCONSISTENT, never a second generation on top', () => {
    const error = refusal(() => planInit(observe({ state: undefined }), {}, volumesFor));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.status).toBe(5);
    expect(error.nextStep).toContain('--purge-data');
  });

  it("control: a volume with the stack's name but no stack label is named and refused", () => {
    const error = refusal(() => planInit(observe({ unlabelled: ['secrets_core'] }), {}, volumesFor));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['secrets_core']);
  });

  it('a finished, intact deployment is verified, not rebuilt; a wrong mode on a file is repairable', () => {
    expect(planInit(observe(), {}, volumesFor)).toMatchObject({ kind: 'verify', repairs: [] });
    const wrong = parseInspect(FILES.replace('|400|', '|444|'));
    expect(planInit(observe({ inspected: wrong }), {}, volumesFor)).toMatchObject({
      kind: 'verify',
      repairs: ['secrets_core/app_core_db_password'],
    });
  });

  it('an interrupted run (its intent record says in_progress) is resumed with the SAME generation', () => {
    const plan = planInit(observe({ state: state({ status: 'in_progress', files: {} }) }), {}, volumesFor);
    expect(plan).toMatchObject({ kind: 'resume', state: { generation: 'g1' } });
  });

  it('control: asking for another mode, edge mode or domain is DEPLOYMENT_FACTS_MISMATCH', () => {
    for (const flags of [
      { mode: 'live' as const },
      { edgeMode: 'acme' as const },
      { domain: 'other.localhost' },
    ]) {
      const error = refusal(() => planInit(observe(), flags, volumesFor));
      expect(error.code).toBe('DEPLOYMENT_FACTS_MISMATCH');
      expect(error.details.length).toBeGreaterThan(0);
    }
  });

  it('control: running init with NO flags on a live deployment adopts it instead of treating the rehearsal defaults as a request', () => {
    const live = state({ mode: 'live', edgeMode: 'acme', domain: 'prometheusedu.com' });
    expect(planInit(observe({ state: live, volumes: all('live') }), {}, volumesFor).kind).toBe('verify');
  });

  it('control: a volume that init created is gone -> INIT_STATE_INCONSISTENT (the secrets no longer match each other)', () => {
    const volumes = all();
    volumes.delete('secrets_edge');
    const error = refusal(() => planInit(observe({ volumes }), {}, volumesFor));
    expect(error.code).toBe('INIT_STATE_INCONSISTENT');
    expect(error.details).toEqual(['volume secrets_edge']);
  });

  it('control: a secret whose content changed, or that is missing, is refused naming the file', () => {
    const changed = parseInspect(FILES.replace('aaaaaaaaaaaaaaaa', 'dddddddddddddddd'));
    expect(refusal(() => planInit(observe({ inspected: changed }), {}, volumesFor)).details).toEqual([
      'changed: secrets_core/app_core_db_password',
    ]);
    expect(refusal(() => planInit(observe({ inspected: EMPTY }), {}, volumesFor)).details).toEqual([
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
