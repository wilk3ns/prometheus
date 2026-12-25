import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTx } from '@prometheus/db';
import { adminSql } from '@prometheus/db/testing';
import { KyselyAiSpendInputs, overspentCalls, voiceCallBreaches } from '../src/modules/econ/index.js';
import { incidentKey, TicketIncidentSink } from '../src/modules/ops/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import { testIds } from './support/ids.js';

/**
 * [ENG-T8 P8a, reviewer M-6 and H-4][guardrails: GR-CB-008 voice call ceiling USD 0.79; docs/09 per-call caps; WF-15 pages once] the SQL of `KyselyAiSpendInputs` over the real cost ledger and budgets, as
 * `app_core` (every case runs in a transaction that rolls back: the ledger is write-once), and the once-ever page through the real ticket sink (`ops.raise_ticket_once`).
 */
describe('[ENG-T8 P8a] the spend inputs and the once-ever page', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', CAMPAIGNS_ENABLED: 'false' });
  });
  afterAll(async () => {
    await h?.close();
  });

  const ROLLBACK = new Error('rollback');
  /** Runs `work` against the adapter inside a transaction that is always rolled back; returns what `work` returned. */
  const inRolledBackTx = async <T>(
    work: (adapter: KyselyAiSpendInputs, exec: (sqlText: string) => Promise<void>) => Promise<T>,
  ): Promise<T> => {
    let out: T | undefined;
    await runTx(h.runtime.db, 'DEFAULT', async (trx) => {
      const { sql } = await import('kysely');
      out = await work(new KyselyAiSpendInputs(trx), async (text) => {
        await sql.raw(text).execute(trx);
      });
      throw ROLLBACK;
    }).catch((e: unknown) => {
      if (e !== ROLLBACK) throw e;
    });
    return out as T;
  };
  const ledger = (
    callKey: string,
    subsystem: string,
    usd: number,
    basis = 'MEASURED',
    age = '0 seconds',
  ): string =>
    `INSERT INTO econ.ai_usage_ledger (id, idempotency_key, call_key, subsystem, route, provider, family, model_or_sku, prompt_id, prompt_version, prompt_hash, estimated_cost_usd, outcome, cost_basis, created_at)
     VALUES ('${randomUUID()}', '${randomUUID()}', '${callKey}', '${subsystem}', 'r', 'openai', 'openai-gpt', 'm', 'p', '1', '${'a'.repeat(64)}', ${usd}, 'OK', '${basis}', now() - interval '${age}')`;
  const budget = (callKey: string, cap: number, reserved: number): string =>
    `INSERT INTO econ.call_budget (call_key, route, cap_usd, reserved_usd) VALUES ('${callKey}', 'r', ${cap}, ${reserved})`;

  it('budgetedCalls: the booked sum of ALL rows of a key (a lost hedge leg included) against ITS budget cap; a key without a budget row and rows older than 24 h are not returned', async () => {
    const over = `baseline:it-spend-${randomUUID().slice(0, 8)}`;
    const under = `verify:it-spend-${randomUUID().slice(0, 8)}`;
    const noBudget = `baseline:it-spend-nb-${randomUUID().slice(0, 8)}`;
    const old = `baseline:it-spend-old-${randomUUID().slice(0, 8)}`;
    const mine = await inRolledBackTx(async (adapter, exec) => {
      await exec(budget(over, 3, 3));
      await exec(ledger(over, 'WIKI_BASELINE', 2.5));
      await exec(ledger(over, 'WIKI_BASELINE', 0.9, 'RESERVATION'));
      await exec(budget(under, 3, 1));
      await exec(ledger(under, 'WIKI_DEEP_VERIFY', 1));
      await exec(ledger(noBudget, 'WIKI_BASELINE', 50));
      await exec(budget(old, 3, 3));
      await exec(ledger(old, 'WIKI_BASELINE', 9, 'MEASURED', '25 hours'));
      return (await adapter.budgetedCalls()).filter((c) => [over, under, noBudget, old].includes(c.callKey));
    });
    expect(mine.map((c) => c.callKey).sort()).toEqual([over, under].sort());
    expect(mine.find((c) => c.callKey === over)).toEqual({ callKey: over, bookedUsd: 3.4, capUsd: 3 });
    expect(overspentCalls(mine).map((s) => s.callKey)).toEqual([over]);
  });

  it('voiceCalls: the summed booked cost of each VOICE key (platform minutes plus agent LLM) and nothing of another subsystem; the ceiling decides the breach at 0.79', async () => {
    const hot = `voice:it-${randomUUID().slice(0, 8)}`;
    const cool = `voice:it-${randomUUID().slice(0, 8)}`;
    const other = `baseline:it-voice-other-${randomUUID().slice(0, 8)}`;
    const mine = await inRolledBackTx(async (adapter, exec) => {
      await exec(ledger(hot, 'VOICE', 0.64));
      await exec(ledger(hot, 'VOICE', 0.16));
      await exec(ledger(cool, 'VOICE', 0.79));
      await exec(ledger(other, 'WIKI_BASELINE', 5));
      return (await adapter.voiceCalls()).filter((c) => [hot, cool, other].includes(c.callKey));
    });
    expect(mine.map((c) => [c.callKey, c.bookedUsd, c.capUsd]).sort()).toEqual(
      [
        [hot, 0.8, null],
        [cool, 0.79, null],
      ].sort(),
    );
    expect(voiceCallBreaches(mine).map((s) => s.callKey)).toEqual([hot]);
  });

  describe('[H-4] the once-ever page through the real sink', () => {
    const sink = () => new TicketIncidentSink(h.runtime.db, testIds());
    const spend = (callKey: string) => ({
      priority: 'P1' as const,
      category: 'AI_BUDGET_OVERSPEND' as const,
      dedupeKey: incidentKey('ai-overspend', callKey),
      summary: { callKey, bookedUsd: 4, limitUsd: 3 },
    });
    const count = (key: string): number =>
      Number(adminSql(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}'`));

    it('raised once, resolved, raised again by the next WF-15 pass: still ONE ticket (CONTROL: the open-dedupe raise opens a second)', async () => {
      const call = `baseline:it-once-${randomUUID().slice(0, 8)}`;
      const incident = spend(call);
      await sink().raiseOnce(incident);
      await sink().raiseOnce(incident);
      expect(count(incident.dedupeKey)).toBe(1);
      adminSql(
        `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = '${incident.dedupeKey}'`,
      );
      for (let pass = 0; pass < 3; pass += 1) await sink().raiseOnce(incident);
      expect(count(incident.dedupeKey)).toBe(1);
      // CONTROL: the ordinary raise re-pages a resolved key (the flood the once-ever definer prevents)
      await sink().raise(incident);
      expect(count(incident.dedupeKey)).toBe(2);
    });

    it('[M-7] a flood summary with its ten call keys is stored as sent, and a repeated pass adds no ticket', async () => {
      const flood = {
        priority: 'P1' as const,
        category: 'AI_BUDGET_OVERSPEND' as const,
        dedupeKey: incidentKey('ai-overspend-flood', `it-${randomUUID().slice(0, 8)}`, 'over-10'),
        summary: {
          calls: 11,
          excessUsd: 66,
          worstCallKeys: Array.from({ length: 10 }, () => `baseline:${randomUUID()}`),
        },
      };
      for (let pass = 0; pass < 3; pass += 1) await sink().raiseOnce(flood);
      expect(count(flood.dedupeKey)).toBe(1);
      expect(
        JSON.parse(
          adminSql(
            `SELECT summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = '${flood.dedupeKey}'`,
          ),
        ),
      ).toEqual(flood.summary);
    });

    it('concurrent passes raise one ticket (the unique index, not an advisory lock, keeps the check and the insert to one ticket)', async () => {
      const incident = spend(`baseline:it-once-par-${randomUUID().slice(0, 8)}`);
      await Promise.all(Array.from({ length: 8 }, () => sink().raiseOnce(incident)));
      expect(count(incident.dedupeKey)).toBe(1);
    });

    it('the definer is executable by app_core only: not by ops_api, the ops-api login or PUBLIC', () => {
      const may = (role: string): string =>
        adminSql(
          `SELECT has_function_privilege('${role}', 'ops.raise_ticket_once(uuid, text, text, text, jsonb)', 'EXECUTE')::text`,
        );
      expect([may('app_core'), may('ops_api'), may('ops_api_server'), may('public')]).toEqual([
        'true',
        'false',
        'false',
        'false',
      ]);
    });
  });
});
