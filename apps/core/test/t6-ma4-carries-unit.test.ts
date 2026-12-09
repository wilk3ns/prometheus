import { describe, expect, it } from 'vitest';
import { APP_1, MATCHING_BASELINE, build } from './support/blueprint-fakes.js';

/** [T6-M-A4][architect M-A3b C2 L-2] WF-02 reports a material finding only for an admission it applied. */
describe('[L-2][HUMAN-2] a material finding is reported only for an admission THIS workflow applied (or finished after a crash)', () => {
  const minor = { ...MATCHING_BASELINE, tuitionAnnualEur: 3900 };
  const uniUpdates = (t: ReturnType<typeof build>) => t.notices.filter((n) => n.kind === 'UNI_UPDATE');

  it('a MINOR tuition move: the applied run tells the applicant once; a run another actor beat (NOT_RESOLVING, any other status) tells nobody', async () => {
    const applied = build({ baseline: minor, apply: [{ kind: 'APPLIED', status: 'COLLECTING_DOCS' }] });
    expect(await applied.resolver.resolve(applied.io, APP_1)).toBe('COLLECTING_DOCS');
    expect(uniUpdates(applied)).toHaveLength(1); // CONTROL: the applied run reports
    for (const status of ['SWAPPED_CLOSED', 'OPS_REVIEW_REQ', 'SUBMITTED', 'MISSING'] as const) {
      const lost = build({ baseline: minor, apply: [{ kind: 'NOT_RESOLVING', status }] });
      expect(await lost.resolver.resolve(lost.io, APP_1)).toBe('NOT_RESOLVING');
      expect(uniUpdates(lost)).toEqual([]);
    }
  });

  it('a MISSING baseline: the applied run raises the ONE P2; a lost run raises none (the pre-fix order raised it before the apply)', async () => {
    const applied = build({ baseline: null, apply: [{ kind: 'APPLIED', status: 'COLLECTING_DOCS' }] });
    await applied.resolver.resolve(applied.io, APP_1);
    expect(applied.facing.raised.map((i) => i.category)).toEqual(['MATERIAL_CHANGE_BASELINE_MISSING']);
    const lost = build({ baseline: null, apply: [{ kind: 'NOT_RESOLVING', status: 'SWAPPED_CLOSED' }] });
    await lost.resolver.resolve(lost.io, APP_1);
    expect(lost.facing.raised).toEqual([]);
  });

  it('commit-then-crash replay (NOT_RESOLVING with a state this workflow produces): the report is finished, keyed so a second send is one', async () => {
    for (const status of ['COLLECTING_DOCS', 'READY_TO_SUBMIT'] as const) {
      const t = build({ baseline: minor, apply: [{ kind: 'NOT_RESOLVING', status }] });
      expect(await t.resolver.resolve(t.io, APP_1)).toBe(status);
      expect(uniUpdates(t)).toHaveLength(1);
      expect(uniUpdates(t)[0]?.dedupeKey).toContain(APP_1);
    }
  });
});
