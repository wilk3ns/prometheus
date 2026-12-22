import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCacheConfig, loadWikiCuratorConfig } from '@prometheus/config';
import type { Citation } from '@prometheus/contracts';
import {
  openWikiServices,
  type CuratorRuntime,
  type WikiServices,
} from '../../../apps/wiki-curator/src/bootstrap.js';
import { openRuntime } from '../../../apps/wiki-curator/src/composition/dev.js';
import {
  GoldenNodeInvalidError,
  importGolden,
  readGoldenPlan,
} from '../../../apps/wiki-curator/src/curator/golden-importer.js';
import {
  citationAllowlistReport,
  goldenProvenanceReport,
} from '../../../apps/wiki-curator/src/curator/golden-provenance.js';
import { decideBaselinePublish } from '../../../apps/wiki-curator/src/curator/publish-gate.js';
import { unquarantine, UnquarantineError } from '../../../apps/wiki-curator/src/curator/unquarantine.js';
import { validateProposal, type ValidationInput } from '../../../apps/wiki-curator/src/curator/validators.js';
import { GOLDEN_FILES, goldenPath, seedAllowlist, seedPath } from './support/golden.js';

/**
 * [T3-G8] Curator upgrades: Q1/B4 golden provenance (0 FIXTURE_VALUE_UNCITED), Q4 citation allowlist (report +
 * import-golden), Q2 value entailment on AI-curated proposals, Q3 ops `unquarantine` (CLI + node_revision).
 */
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = `${ROOT}apps/wiki-curator/dist/cli.js`;

describe('[T3-G8] curator-t3-upgrades: Q1 / Q2 / Q3 / Q4', () => {
  let runtime: CuratorRuntime;
  let services: WikiServices;
  beforeAll(async () => {
    runtime = await openRuntime(loadWikiCuratorConfig(process.env));
    services = openWikiServices(runtime, loadCacheConfig(process.env));
  });
  afterAll(async () => {
    await services?.close();
    await runtime?.close();
  });

  it('[Q1/B4] golden provenance: 0 FIXTURE_VALUE_UNCITED, all 28 ratified paths under ARCHITECT_RATIFIED_GOLDEN_V2', async () => {
    const plans = await Promise.all(GOLDEN_FILES.map((f) => readGoldenPlan(goldenPath(f))));
    const report = goldenProvenanceReport(plans);
    expect(report.totals.FIXTURE_VALUE_UNCITED).toBe(0);
    expect(report.totals.ARCHITECT_RATIFIED_GOLDEN_V2).toBe(28); // 15 matcher + 12 non-matcher + PoliMi portal
    expect(report.matcherInputsPendingRatification).toBe(0);
    const portal = report.entries.find((e) => e.nodeKey === 'polimi' && e.path === 'primary_portal_type');
    expect(portal?.basis).toBe('ARCHITECT_RATIFIED_GOLDEN_V2');
  });

  it('[Q4] 100% of golden citation hosts pass the seed allowlist; the CLI report exits 0', async () => {
    const plans = await Promise.all(GOLDEN_FILES.map((f) => readGoldenPlan(goldenPath(f))));
    const report = citationAllowlistReport(plans, await seedAllowlist());
    expect(report.checked).toBeGreaterThan(20);
    expect(report.failing).toEqual([]);
    const cli = spawnSync(process.execPath, [CLI, 'golden-provenance-report', '--seed', seedPath()], {
      env: process.env,
      encoding: 'utf8',
    });
    expect(cli.status, cli.stderr).toBe(0);
    const out = JSON.parse(cli.stdout) as {
      totals: Record<string, number>;
      citationAllowlist: { failing: unknown[] };
    };
    expect(out.totals['FIXTURE_VALUE_UNCITED']).toBe(0);
    expect(out.citationAllowlist.failing).toEqual([]);
  });

  it('[Q4] import-golden refuses a plan whose citations leave wiki.official_domain_allowlist (nothing written)', async () => {
    const plan = await readGoldenPlan(goldenPath('golden-polimi-msc-cse-2027.json'));
    const allowlisted = await seedAllowlist();
    const withoutTransit = (url: URL) => !url.hostname.endsWith('atm.it') && allowlisted(url);
    await expect(
      importGolden({ ...services, clock: runtime.clock, isAllowlisted: withoutTransit }, plan),
    ).rejects.toBeInstanceOf(GoldenNodeInvalidError);
  });

  describe('[Q2] value entailment on AI-curated proposals', () => {
    const SID = randomUUID();
    const URL_A = 'https://www.pw.edu.pl/studies-offer';
    const TEXT =
      'Annual tuition fee for Non-EU students: € 5 520. Payment by credit card is currently unavailable; ' +
      'please pay by bank transfer.';
    const base = (
      fields: Record<string, unknown>,
      citations: ValidationInput['proposal']['citations'],
    ): ValidationInput => ({
      expectedNodeKey: 'wut:bsc-x:2027-FALL',
      nodeKeyOf: () => 'wut:bsc-x:2027-FALL',
      proposal: { node_key: 'wut:bsc-x:2027-FALL', fields, citations },
      snapshots: new Map([
        [
          SID,
          {
            id: SID,
            requestedUrl: URL_A,
            finalUrl: URL_A,
            cleanText: TEXT,
            retrievedAt: '2026-11-20T10:00:00Z',
          },
        ],
      ]),
      isAllowlisted: (u) => u.hostname.endsWith('pw.edu.pl'),
      lockedPaths: [],
      existingFields: undefined,
      requiredPaths: Object.keys(fields),
      boundIdentity: {},
      wildcardPaths: [],
    });
    const cite = (field_path: string, verbatim_quote: string) => ({
      field_path,
      snapshot_id: SID,
      source_url: URL_A,
      verbatim_quote,
      retrieved_at: '2026-11-20T10:00:00Z',
    });

    it('quarantines Agent A proposing 4680 behind the real quote "€ 5 520"', () => {
      const v = validateProposal(
        base({ tuition_annual_eur: 4680 }, [
          cite('tuition_annual_eur', 'Annual tuition fee for Non-EU students: € 5 520.'),
        ]),
      );
      expect(v.errors.map((e) => e.code)).toEqual(['VALUE_NOT_ENTAILED', 'REQUIRED_PATH_UNCITED']);
      const gate = decideBaselinePublish({
        validatorErrors: v.errors,
        requiredPaths: ['tuition_annual_eur'],
        abstainFields: [],
      });
      expect(gate.pass).toBe(false); // WF-19 / WF-03 commit this node as QUARANTINED
      const ok = validateProposal(
        base({ tuition_annual_eur: 5520 }, [
          cite('tuition_annual_eur', 'Annual tuition fee for Non-EU students: € 5 520.'),
        ]),
      );
      expect(ok.errors).toEqual([]);
    });

    it('permits negated boolean prose (credit_card_accepted = false)', () => {
      const v = validateProposal(
        base({ credit_card_accepted: false }, [
          cite('credit_card_accepted', 'Payment by credit card is currently unavailable'),
        ]),
      );
      expect(v.errors).toEqual([]);
    });
  });

  it('[Q3] unquarantine clears a QUARANTINED node with an immutable HUMAN node_revision; < 20-char reasons are rejected', async () => {
    const id = `PL-UNQ${randomUUID().slice(0, 6).toUpperCase()}`;
    const citations: Citation[] = ['city_name_en', 'minor_consents_json', 'attributes_json'].map(
      (field_path) => ({
        field_path,
        snapshot_id: null,
        source_url: 'https://www.wtp.waw.pl/en/',
        verbatim_quote: 'Warsaw public transport tickets for students',
        retrieved_at: '2026-11-20T10:00:00Z',
      }),
    );
    const written = await services.layers.writeNode({
      layer: 'CITY',
      nodeKey: id,
      fields: {
        id,
        country_iso2: 'PL',
        city_name_en: 'Unquarantine City',
        monthly_living_min_eur: 600,
        monthly_living_max_eur: 900,
        minor_consents_json: [],
        attributes_json: {},
      },
      depth: 'BASELINE',
      score: null,
      citations,
      slotCompleteness: {},
      wikiStatus: null,
      lockedPaths: [],
      expectedVersion: 0,
      actor: 'AI_CURATOR',
      reason: 'curator-t3-upgrades fixture',
      verifiedAt: new Date(),
      evidenceBasis: 'VERIFIED_CITATIONS',
    });
    const quarantinedVersion = await services.layers.quarantineNode({
      layer: 'CITY',
      nodeKey: id,
      expectedVersion: written.version,
      actor: 'AI_CURATOR',
      reason: 'WF-03 quarantine',
      reasonCode: 'OTHER',
      evidence: {},
    });
    const req = {
      layer: 'CITY' as const,
      nodeKey: id,
      season: '2027-FALL',
      depth: 'BASELINE' as const,
      activate: false,
      actor: 'ops.alice',
    };
    await expect(
      unquarantine({ ...services, clock: runtime.clock }, { ...req, reason: 'too short' }),
    ).rejects.toBeInstanceOf(UnquarantineError);
    // the CLI refuses short reasons before opening any connection
    const cli = spawnSync(
      process.execPath,
      [
        CLI,
        'unquarantine',
        '--layer',
        'CITY',
        '--node',
        id,
        '--season',
        '2027-FALL',
        '--depth',
        'BASELINE',
        '--actor',
        'ops.alice',
        '--reason',
        'short',
      ],
      { env: process.env, encoding: 'utf8' },
    );
    expect(cli.status).toBe(1);
    expect(cli.stderr).toMatch(/at least 20 characters/);

    const reason = 'Verified against the official WTP tariff page on 2026-11-20 by ops review';
    const viaCli = spawnSync(
      process.execPath,
      [
        CLI,
        'unquarantine',
        '--layer',
        'CITY',
        '--node',
        id,
        '--season',
        '2027-FALL',
        '--depth',
        'BASELINE',
        '--actor',
        'ops.alice',
        '--reason',
        reason,
      ],
      { env: process.env, encoding: 'utf8' },
    );
    expect(viaCli.status, viaCli.stderr).toBe(0);
    const node = await services.layers.findNode('CITY', id);
    expect(node?.depth).toBe('BASELINE');
    expect(node?.version).toBe(quarantinedVersion + 1);
    const revision = await runtime.db
      .selectFrom('wiki.node_revision')
      .select(['actor', 'reason', 'version'])
      .where('node_key', '=', id)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(revision).toEqual({
      actor: 'HUMAN',
      reason: `[CLI:ops.alice] ${reason}`,
      version: quarantinedVersion + 1,
    });
    // a node that is not QUARANTINED cannot be "cleared" again
    await expect(
      unquarantine({ ...services, clock: runtime.clock }, { ...req, reason }),
    ).rejects.toBeInstanceOf(UnquarantineError);
  });
});
