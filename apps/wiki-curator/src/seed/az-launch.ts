import { createHash } from 'node:crypto';
import { parseSeed, SeedValidationError, type SeedPolicy } from './seed.js';

/**
 * The launch catalogue of the AZ corridor: a byte copy of the vault file `engineering/fixtures/seed-az-launch-catalog-2027.json`, kept in `fixtures/wiki/`. The hash is pinned, so a changed copy (or a new
 * version in the vault that was not reviewed) is refused instead of seeded.
 */
export const AZ_LAUNCH_SHA256 = '6e3d9a3566b3f7b1fb454d7e61a6984d73354d5844409f40d787d86f38dafec8';
export const AZ_LAUNCH_EXPECTED = Object.freeze({ universities: 29, domains: 58, targets: 68 });

export function parseAzLaunch(bytes: Buffer, policy: SeedPolicy): ReturnType<typeof parseSeed> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== AZ_LAUNCH_SHA256)
    throw new SeedValidationError([
      `SEED_FIXTURE_HASH: the catalogue file is not the reviewed one (sha256 ${sha256})`,
    ]);
  const seed = parseSeed(JSON.parse(bytes.toString('utf8')), policy);
  const seen = {
    // a university is the first part of the keys of its programme targets (`polimi:msc-cse:2027-FALL`)
    universities: new Set(
      seed.crawl_targets.filter((t) => t.layer_hint === 'PROGRAM').map((t) => t.target_key.split(':')[0]),
    ).size,
    domains: seed.allowlisted_domains.length,
    targets: seed.crawl_targets.length,
  };
  if (JSON.stringify(seen) !== JSON.stringify(AZ_LAUNCH_EXPECTED))
    throw new SeedValidationError([`the catalogue does not hold what was agreed: ${JSON.stringify(seen)}`]);
  return seed;
}
