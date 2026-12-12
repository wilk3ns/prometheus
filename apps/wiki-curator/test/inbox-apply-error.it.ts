import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import type { InboxStore } from '../src/inbox/ports.js';
import { APPLY_FAILURES_BEFORE_CLOSE, FAILED_REQUEST_COOLDOWN_MS } from '../src/inbox/request-processor.js';
import {
  ensureOfficialHost,
  openInboxIt,
  OFFICIAL_HOST,
  SEASON,
  seedUniversity,
  uniqueId,
  type InboxIt,
} from './support/inbox-it.js';
import {
  enrollAdmin,
  outcomeCount,
  outcomeOf,
  receiptCount,
  stageBreakerQuarantine,
  stageRequest,
  type StagedAdmin,
} from './support/ops-staging.js';

/**
 * [T6-M-C2b][review C2 N-2][guardrails: CB-04 refund-signal quarantine, ADR-020] a request that keeps failing to apply is never dropped silently, over REAL rows:
 * an ordinary request is closed with exactly one `REJECTED_INVALID / APPLY_ERROR` outcome (the ops-api's watch pages a P1 from it, see `t6-mc2b-rejection-watch.it.ts`);
 * an urgent quarantine is NEVER closed, whoever filed it: it stays pending, a P0 is logged each time, and the watch pages a P0 for it.
 * The fault is injected at the last step of the apply transaction (the revision lookup), so the real apply runs and the real transaction rolls back.
 */
const failingStore = (real: InboxStore): InboxStore => ({
  pendingIds: (limit) => real.pendingIds(limit),
  transaction: (work) =>
    real.transaction((tx) =>
      work(
        new Proxy(tx, {
          get: (target, prop) =>
            prop === 'revisionId'
              ? () => Promise.reject(new Error('injected: connection reset'))
              : (Reflect.get(target, prop) as unknown),
        }),
      ),
    ),
});

describe('[T6-M-C2b][review C2 N-2] a request that cannot be applied is never dropped silently', () => {
  let it$: InboxIt;
  let editor: StagedAdmin;
  const requestIds: string[] = [];
  const now = { ms: Date.now() };
  const clock = (): Date => new Date(now.ms);

  beforeAll(async () => {
    it$ = await openInboxIt();
    ensureOfficialHost();
    editor = await enrollAdmin('WIKI_EDITOR');
  });
  afterAll(async () => {
    for (const id of requestIds)
      adminSql(
        `DELETE FROM apps.wiki_curator_request WHERE id = '${id}' AND NOT EXISTS (SELECT 1 FROM wiki.curator_request_outcome WHERE request_id = '${id}')`,
      );
    await it$?.close();
  });

  const university = async (): Promise<string> => {
    const id = uniqueId('it-ae');
    await seedUniversity(it$.layers, id);
    return id;
  };
  const rounds = async (processor: ReturnType<InboxIt['processorOver']>, n: number): Promise<void> => {
    for (let i = 0; i < n; i += 1) {
      await processor.tick();
      now.ms += FAILED_REQUEST_COOLDOWN_MS + 1;
    }
  };
  const versionOf = (id: string): string =>
    adminSql(`SELECT verification_depth || ':' || version FROM wiki.university WHERE id = '${id}'`);

  it('an ordinary request that fails five times is closed with ONE REJECTED_INVALID / APPLY_ERROR outcome and leaves no writes; CONTROL: one attempt short it is still pending, and a healthy store applies it', async () => {
    const uni = await university();
    const staged = stageRequest(editor, {
      kind: 'HUMAN_EDIT',
      layer: 'UNIVERSITY',
      node_key: uni,
      season: SEASON,
      expected_version: 1,
      field_path: 'credit_card_accepted',
      value: true,
      source_url: `https://www.${OFFICIAL_HOST}/admissions`,
      verbatim_quote: 'Application fees may be paid by credit card.',
      lock: true,
      reason: 'official page changed',
    });
    requestIds.push(staged.requestId);
    const before = versionOf(uni);
    const failing = it$.processorOver(failingStore(it$.store), clock);
    await rounds(failing, APPLY_FAILURES_BEFORE_CLOSE - 1);
    expect(outcomeCount(staged.requestId)).toBe(0); // CONTROL: one short of the limit
    expect(versionOf(uni)).toBe(before); // the failed attempts rolled back, apply included
    await rounds(failing, 1);
    expect(outcomeOf(staged.requestId)).toBe('REJECTED_INVALID:APPLY_ERROR');
    expect(outcomeCount(staged.requestId)).toBe(1);
    expect(receiptCount(staged.requestId)).toBe(0);
    expect(versionOf(uni)).toBe(before);
  });

  it.each([
    ['the CB-04 breaker (no proof)', 'CB04_BREAKER'],
    ['a founder (step-up)', 'BACKOFFICE'],
  ] as const)(
    'an urgent quarantine from %s is NEVER closed: after 2 x the limit it has no outcome, a P0 is logged every retry, and it is still applicable by a healthy store (CONTROL)',
    async (_label, source) => {
      const uni = await university();
      const base = {
        layer: 'UNIVERSITY',
        node_key: uni,
        season: SEASON,
        reason: 'refund signal on the node',
      };
      const requestId =
        source === 'CB04_BREAKER'
          ? stageBreakerQuarantine(base)
          : stageRequest(await enrollAdmin('SUPER_ADMIN'), { kind: 'QUARANTINE_URGENT', ...base }).requestId;
      requestIds.push(requestId);
      const before = versionOf(uni);
      it$.logs.length = 0;
      const failing = it$.processorOver(failingStore(it$.store), clock);
      await rounds(failing, APPLY_FAILURES_BEFORE_CLOSE * 2);
      expect(outcomeCount(requestId)).toBe(0);
      const p0 = it$.logs.filter((l) => l['severity'] === 'P0' && l['request_id'] === requestId);
      expect(p0.length).toBeGreaterThanOrEqual(APPLY_FAILURES_BEFORE_CLOSE);
      expect(p0[0]).toMatchObject({ event: 'WIKI_URGENT_QUARANTINE_UNAPPLIED' });
      expect(versionOf(uni)).toBe(before); // nothing was applied by the failed attempts
      // CONTROL: the fault was the injected one; the same request applies on a healthy store
      expect(await it$.processor.processOne(requestId)).toBe('APPLIED');
      expect(outcomeCount(requestId)).toBe(1);
    },
  );
});
