import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PREFLIGHTS, runPreflight } from '../../../scripts/db-rollback-preflights.mjs';

/**
 * [ENG-T8 P13] The migration registry, without a database: every migration from 0034 on answers the rollback preflight by name (a migration with nothing to protect says so explicitly), and the
 * shipped migrations 0017-0046 are byte-frozen (0001-0016 are pinned in `rollback-preflight.it.ts`).
 */
const DIR = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
const FILES = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const versionOf = (file: string): string => file.split('_')[0] ?? '';
const FIRST_TOTAL = '2026121900034';

const unregistered = (registry: Readonly<Record<string, unknown>>): string[] =>
  FILES.map(versionOf).filter((v) => v >= FIRST_TOTAL && !Object.hasOwn(registry, v));

describe('[ENG-T8 P13] rollback preflights are total', () => {
  it('every migration from 0034 on has an entry, and every entry names a migration', () => {
    expect(unregistered(PREFLIGHTS)).toEqual([]);
    const versions = new Set(FILES.map(versionOf));
    expect(Object.keys(PREFLIGHTS).filter((v) => !versions.has(v))).toEqual([]);
  });

  it('0036, 0038 and 0041 have nothing to refuse: their check asks the database nothing', () => {
    const neverAsked = (): string => {
      throw new Error('the check read the database');
    };
    for (const version of ['2026121900036', '2026121900038', '2026122400041'])
      expect(runPreflight(neverAsked, 'db', version)).toBeUndefined();
  });

  it('FAILING CONTROL: a registry without the 0038 entry is reported', () => {
    const { '2026121900038': _removed, ...without } = PREFLIGHTS;
    expect(unregistered(without)).toEqual(['2026121900038']);
  });
});

describe('[ENG-T8 P13] shipped migrations are frozen', () => {
  it('0017-0046 are byte-frozen: one sha256 per file (a failure names the edited file)', () => {
    const actual = Object.fromEntries(
      FILES.filter((f) => versionOf(f) >= '2026120800017' && versionOf(f) <= '2026122500046').map((f) => [
        f,
        createHash('sha256')
          .update(readFileSync(`${DIR}${f}`, 'utf8').replaceAll('\r\n', '\n'))
          .digest('hex'),
      ]),
    );
    expect(actual).toEqual(FROZEN_0017_0046);
  });
});

const FROZEN_0017_0046: Readonly<Record<string, string>> = {
  '2026120800017_t6_msg_ops_tel_fb.sql': 'd3e40b62c420dd7146ab55da9478fa938a9946d755c411aa99dce47477d7e39e',
  '2026120800018_t6_refund_approval_and_corrections.sql':
    'fd5307a21bd75bff027f104aff6f6e4cf29436edbb15ca75bd16b1d5034ce2ed',
  '2026120800019_t6_counselor_rate_card.sql':
    'a38cb21ede83ae767e70ac15955c2bbc0d4fed6cd8831e051ca736cee66f5383',
  '2026121000020_t6_mc2a_stepup_wrappers_and_foundations.sql':
    'a668a0e8d48a1779acd7256cff5a38d73a784740431c296581ac2fd26c39888a',
  '2026121000021_t6_mc2a_hardening_and_rbac.sql':
    '888a0e57c98ad9a5dd5d3be6af17e19b904ddde34a6a8aafeb4bec1d5b925e2e',
  '2026121000022_t6_mc2b_crawler_admin.sql':
    '4a8ef0a0887588fe856601eaa25fabf8b0a3bf7f50177c8300051c7f52334693',
  '2026121200023_t6_mc3_assertion_verdict.sql':
    '5a7350fd01088f3c1c613ada456ed40f975ddd77aa4345561c7e68710f386ceb',
  '2026121200024_t6_mc3_manual_resolution.sql':
    'b9a703be03154236428391f35b31d57b83874ebdb11b7d5e2c8edf62f650e6fa',
  '2026121400025_t7_deltas.sql': '43b5535e41cd80c4d5a036210ed371bc536f2c6197382e7a52fa03a458e56d9c',
  '2026121400026_t7_m02_ops_deltas.sql': 'ec45efa262c08b93651db537059ce335a1ff3a316fc6e58a122b32fcf7857bd7',
  '2026121500027_t7_refresh_grace.sql': 'a00ad252067c4fc077c16a9c8e230743b3520652ebf22301ecec66bd9e582860',
  '2026121500028_t7_price_sets.sql': '777138224f14169333dcdf0b35d9e4bb678f6ceb7afec9cec44552fbbef16597',
  '2026121700029_t7_purchase_holds.sql': 'a374a30c65f1d3128ef3d21f8a34fd8c1d0cda7d8f48d2ca48252c9c2b2fca47',
  '2026121700030_t7_art9_consent_evidence.sql':
    '96fbe2bf99269b618299cc50f2774771a0a89bd7ebdfcf817c0d1b62ec0bae0d',
  '2026121800031_t7_intent_confirmation.sql':
    '975a86cf75a9128279cecd9176125ff63790de52fab84b9f0d977d4c39e0384e',
  '2026121800032_t7_campaigns.sql': 'e2f21208d82841e2bdf44040fc27e613f38325c90cc9d412f0c8764fe5e69f9f',
  '2026121800033_t7_campaign_contract.sql':
    'b55443641dcb94ac78ebab09e77e11327a8c52998fedc6bfb30e48b8e0e2becb',
  '2026121900034_t8_ops_api_grants.sql': 'eccd3d1a1a1c06b3441e52806a9f757ce8fb167013bf1cfe5d198f1199eaf356',
  '2026121900035_t8_art9_lock.sql': 'd1b66c3e565eac7607cc03d7c2215aff81c4f1e94f15462e8e1110a87c4eca80',
  '2026121900036_t8_wiki_spend_gate.sql': 'a46fe773c2d67532d9193ea133f0435573fbade4de45d595a76310f5e3b38f24',
  '2026121900037_t8_campaign_decisions.sql':
    'b726c1707382946aba734acf0ef33aea4f3b7c7e5ea7d771423100576160a772',
  '2026121900038_t8_campaign_holds.sql': 'ddc3556e4119717c17e2ce3dad070450e2c517691678d262e0fd67df1b440c9a',
  '2026122300039_t8_experiment_halt.sql': '4630375521d1af7db09d486f807feb86e393000c0a668b2e30dfa5b8db47d9fd',
  '2026122300040_t8_minor_correction.sql': '777ed8768e39d06971c52f0029c1c369579d22cd9877dc985072cc2615cd29de',
  '2026122400041_t8_step_up_verification.sql':
    'c2a30a17bbc71408d2b1131a22c8919b199fbdc8348dc5113c333debd5e94f5f',
  '2026122400042_t8_r5_ops_fences.sql': 'b2c52765d72dcf876bd6c282b431bba77f4002818a967a3a22ae03f46aa7f8fe',
  '2026122400043_t8_r5_takeover_mail_fences.sql':
    '485f4d688c3b6593bfeec759f72b9e4152c1a4baf07c2bb2e5cfdd950ff83a8f',
  '2026122400044_t8_ops_write_surface_fences.sql':
    '798d1c5a3a0e9f4bf691d117b64d03d1f09d43f6fdf1aa1cef64c57f82a405c9',
  '2026122400045_t8_ticket_page_fences.sql':
    '7d06b16cee3f95d5d7864de8d513ba8c5e48246d8f0754937d3a6e7fc997d082',
  '2026122500046_t8_page_record_core_claims.sql':
    '8c21192e29f5f88ed0d47df121ef2046c458505282bbcd8e1e8a7489b5827ac6',
};
