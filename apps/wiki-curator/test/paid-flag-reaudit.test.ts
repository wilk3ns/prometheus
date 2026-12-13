import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { WikiLayer } from '@prometheus/contracts';
import { applyPaidFlagReaudit, type ReauditTx } from '../src/inbox/apply/paid-flag-reaudit.js';
import type { CrawlRunInsert, InboxRequestRow } from '../src/inbox/ports.js';

/**
 * [T7-M-0.2][CB-04 paid-flag, ENG-T7 ruling 5][guardrails: a model never picks a crawl target; the re-audit re-verifies and never quarantines or edits] the apply step of a `PAID_FLAG_REAUDIT` request over a
 * recording fake of the narrow seam it uses. Each refusal has the control that shows the fixture is otherwise accepted.
 */
const NODE = 'pw-bsc:2027-FALL';

function fixture(over: { node?: boolean; target?: boolean; active?: boolean; inserted?: boolean } = {}) {
  const runs: CrawlRunInsert[] = [];
  const tx: ReauditTx = {
    layers: {
      findNode: (_layer: WikiLayer, key: string) =>
        Promise.resolve(over.node === false || key !== NODE ? undefined : ({ version: 1 } as never)),
    } as ReauditTx['layers'],
    findBoundCrawlTarget: () =>
      Promise.resolve(over.target === false ? undefined : { targetKey: 'pw-bsc-target', countryIso2: 'PL' }),
    activeRun: () => Promise.resolve(over.active === true ? { mode: 'CRAWL_ONLY' } : undefined),
    insertCrawlRun: (run) => {
      runs.push(run);
      return Promise.resolve(over.inserted !== false);
    },
  };
  return { tx, runs };
}

const row = (payload: Record<string, unknown> = {}): InboxRequestRow => ({
  id: randomUUID(),
  kind: 'PAID_FLAG_REAUDIT',
  source: 'CB04_BREAKER',
  layer: 'PROGRAM_SPEC',
  nodeKey: NODE,
  season: '2027-FALL',
  expectedVersion: null,
  payload: {
    request_id: randomUUID(),
    kind: 'PAID_FLAG_REAUDIT',
    layer: 'PROGRAM_SPEC',
    node_key: NODE,
    season: '2027-FALL',
    reason: 'CB-04 paid-flag: paid households call this spec wrong',
    ...payload,
  },
  payloadSha256: 'a'.repeat(64),
  reason: 'CB-04 paid-flag',
  createdAt: new Date(),
  requestedByAdminId: null,
  challengeSha256: null,
  assertionJson: null,
  credentialId: null,
  assertedSignCount: null,
});

describe('[T7-M-0.2][CB-04] applyPaidFlagReaudit', () => {
  it('files ONE DEEP_VERIFY run of the node-bound target, with no admin, and writes nothing else', async () => {
    const { tx, runs } = fixture();
    const r = row();
    const out = await applyPaidFlagReaudit({ tx, row: r, admin: null });
    expect(out.kind).toBe('APPLIED');
    expect(runs).toEqual([
      {
        requestId: r.id,
        runKind: 'CRAWL_TARGET',
        mode: 'DEEP_VERIFY',
        targetKey: 'pw-bsc-target',
        countryIso2: 'PL',
        season: '2027-FALL',
        adminId: null,
      },
    ]);
  });

  it.each([
    ['the node does not exist', { node: false }, 'NODE_NOT_FOUND'],
    [
      'no active crawl target is bound to the node (a model never picks one)',
      { target: false },
      'NO_BOUND_TARGET',
    ],
  ])('%s: REJECTED_INVALID %s and no run', async (_why, over, detail) => {
    const { tx, runs } = fixture(over);
    expect(await applyPaidFlagReaudit({ tx, row: row(), admin: null })).toEqual({
      kind: 'REJECTED_INVALID',
      detail,
    });
    expect(runs).toHaveLength(0);
  });

  it('a run of the target is already queued or running: NOOP_ALREADY (single flight), and a lost insert race is NOOP_ALREADY too', async () => {
    const busy = fixture({ active: true });
    expect(await applyPaidFlagReaudit({ tx: busy.tx, row: row(), admin: null })).toEqual({
      kind: 'NOOP_ALREADY',
    });
    expect(busy.runs).toHaveLength(0);
    const raced = fixture({ inserted: false });
    expect(await applyPaidFlagReaudit({ tx: raced.tx, row: row(), admin: null })).toEqual({
      kind: 'NOOP_ALREADY',
    });
  });

  it.each([
    ['a payload of another kind', { kind: 'QUARANTINE_URGENT' }],
    ['a layer other than PROGRAM_SPEC', { layer: 'UNIVERSITY' }],
    ['a season that is not a season', { season: 'fall' }],
    ['an unknown key', { extra: 1 }],
  ])(
    '%s is REJECTED_INVALID PAYLOAD_SCHEMA and no run (CONTROL: the untouched payload above is applied)',
    async (_why, over) => {
      const { tx, runs } = fixture();
      expect(await applyPaidFlagReaudit({ tx, row: row(over), admin: null })).toEqual({
        kind: 'REJECTED_INVALID',
        detail: 'PAYLOAD_SCHEMA',
      });
      expect(runs).toHaveLength(0);
    },
  );

  it("a request that carries an admin is not a system request: REJECTED_INVALID PAYLOAD_SCHEMA (the kind is the breaker's alone)", async () => {
    const { tx, runs } = fixture();
    expect(
      await applyPaidFlagReaudit({ tx, row: row(), admin: { id: randomUUID(), role: 'SUPER_ADMIN' } }),
    ).toEqual({
      kind: 'REJECTED_INVALID',
      detail: 'PAYLOAD_SCHEMA',
    });
    expect(runs).toHaveLength(0);
  });
});
