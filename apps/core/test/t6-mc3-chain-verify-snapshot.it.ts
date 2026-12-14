import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs } from 'kysely';
import { connectAs, type Database } from '@prometheus/db';
import { itConnection } from '@prometheus/db/testing';
import {
  FieldDigester,
  KyselyComplianceStore,
  appendVatEvidenceIn,
  verifyChain,
  verifyComplianceChains,
} from '../src/modules/compliance/index.js';

/**
 * [T6-M-C3][review MC2A M-9][guardrails: compliance chain is verifiable while commerce writes (ENG-T4 chain-verify)] the head and the rows of a chain are read in ONE snapshot. A verifier
 * that read them as two statements reported a break whenever a record committed between them: a false alarm on a WORM chain that nothing had touched.
 */
describe('[T6-M-C3][M-9] chain-verify reads the head and the rows from one snapshot', () => {
  let db: Database;
  let writer: Database;
  let digester: FieldDigester;
  let store: KyselyComplianceStore;
  let orderId: string;

  const append = (): Promise<void> =>
    appendVatEvidenceIn(writer, digester, {
      id: randomUUID(),
      orderId,
      attemptId: randomUUID(),
      ipCountry: 'AZ',
      cardBinCountry: null,
      declaredResidency: 'AZ',
      vpnDetected: false,
      asn: null,
      fxRateSource: 'ECB',
      fxRate: '1.8800',
      outcome: 'ACCEPTED',
      clientIp: null,
      createdAt: new Date(),
      evidencePhase: 'CHECKOUT',
    });

  beforeAll(() => {
    digester = new FieldDigester(
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'compliance_digest_key'), 'utf8').trimEnd(),
    );
  });
  beforeAll(async () => {
    db = await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 4 });
    writer = await connectAs('app_core', { ...itConnection('app_core'), maxConnections: 4 });
    store = new KyselyComplianceStore(db, digester);
    // a bare order the evidence rows can point at (app_core may write orders; the evidence table is the walled one)
    orderId = randomUUID();
    await writer
      .insertInto('commerce.order')
      .values({
        id: orderId,
        order_ref: `PRM-IT-${orderId.slice(0, 12)}`,
        applicant_id: null,
        season_code: '2027-FALL',
        catalog_used: 'OPTION_C_VAT_INCLUSIVE',
        price_set_id: sql<string>`(SELECT id FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE'))`,
        priced_inputs_json: '{}',
        priced_sha256: '0'.repeat(64),
        status: 'PENDING_PAYMENT',
        tax_jurisdiction: 'AZ',
        az_vat_regime: 'POST_STS_INCLUSIVE',
        list_subtotal_eur_cents: '0',
        gross_eur_cents: '0',
        net_eur_cents: '0',
        payment_window_expires_at: new Date(Date.now() + 3_600_000),
      })
      .execute();
    await append(); // a chain with at least one record
  });
  afterAll(async () => {
    await db?.destroy();
    await writer?.destroy();
  });

  /** Runs `between` once, right after the first result of a read of `compliance.chain_head`: the exact window of the old race. */
  const pauseAfterHead = (between: () => Promise<void>): KyselyPlugin => {
    const heads = new Set<string>();
    let fired = false;
    return {
      transformQuery: ({ node, queryId }: PluginTransformQueryArgs) => {
        if (JSON.stringify(node).includes('chain_head')) heads.add(queryId.queryId);
        return node;
      },
      transformResult: async ({ result, queryId }: PluginTransformResultArgs) => {
        if (heads.has(queryId.queryId) && !fired) {
          fired = true;
          await between();
        }
        return result;
      },
    };
  };

  it('CONTROL: the two-statement path (the pre-fix shape) with a record committed between the head read and the row read reports a break that is not there', async () => {
    const { rows, head } = await store.readChain(
      db.withPlugin(pauseAfterHead(append)),
      'non_eu_vat_evidence',
    );
    const report = verifyChain('non_eu_vat_evidence', rows, head, digester);
    expect(report.ok).toBe(false);
    expect(report.head_matches).toBe(false);
    // the chain itself is intact: a verifier that reads one snapshot afterwards is clean
    expect((await verifyComplianceChains(store, digester)).every((r) => r.ok)).toBe(true);
  });

  it('the same pause inside loadChain changes nothing: the record that commits in the window is not seen, head and rows agree', async () => {
    const racing = new KyselyComplianceStore(db.withPlugin(pauseAfterHead(append)), digester);
    const report = verifyChain(
      'non_eu_vat_evidence',
      ...(await racing.loadChain('non_eu_vat_evidence').then(({ rows, head }) => [rows, head] as const)),
      digester,
    );
    expect(report.ok, JSON.stringify(report)).toBe(true);
  });

  it('200 verifications against a concurrent appender: 0 false failures', async () => {
    let stop = false;
    let appended = 0;
    const appender = (async () => {
      while (!stop) {
        await append();
        appended += 1;
      }
    })();
    const failures: string[] = [];
    try {
      for (let i = 0; i < 200; i += 1) {
        for (const report of await verifyComplianceChains(store, digester))
          if (!report.ok) failures.push(JSON.stringify(report));
      }
    } finally {
      stop = true;
      await appender;
    }
    expect(appended).toBeGreaterThan(20); // the writer really ran alongside
    expect(failures).toEqual([]);
  }, 300_000);
});
