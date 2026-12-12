import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { SeedFile } from '@prometheus/contracts';
import { validateAllowlistHost, type AllowlistHostOptions, type IdGen } from '@prometheus/kernel';
import { type AllowlistOptions, DomainAllowlist } from '../crawler/allowlist.js';
import { parseHttpUrl } from '../crawler/url.js';
import type { WikiRepository } from '../persistence/wiki-repository.js';

export class SeedValidationError extends Error {
  override readonly name = 'SeedValidationError';
  constructor(readonly problems: readonly string[]) {
    super(`Invalid seed file:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

export interface SeedPolicy {
  /** The port policy the crawler applies (default ports only, except configured local fixture hosts). */
  readonly allowlist?: AllowlistOptions;
  /** The host policy of the allow-list (COMM-ARCH-T6-OPTION-B section 3.2 item 1): the same function the admin route and the curator run on a founder's request. */
  readonly host: AllowlistHostOptions;
}

/** The seed policy of a runtime: the crawler's port policy and the host policy share the local fixture hosts (empty outside the local profile). */
export function seedPolicyFor(config: {
  readonly publicBaseDomain: string;
  readonly crawler: { readonly localFixtureHosts: readonly string[] };
}): SeedPolicy {
  return {
    allowlist: { nonDefaultPortHosts: new Set(config.crawler.localFixtureHosts) },
    host: { publicBaseDomain: config.publicBaseDomain, fixtureHosts: config.crawler.localFixtureHosts },
  };
}

/**
 * Validates a seed document: schema (seed-targets-v1.0), every allowlisted host under the allow-list host policy (`validateAllowlistHost`; the local fixture
 * hosts are the only exemption), unique hosts / target keys, and every seed URL must be covered by the allowlist in the same document under the same port
 * policy the crawler applies, since the crawler would refuse it anyway.
 */
export function parseSeed(json: unknown, policy: SeedPolicy): SeedFile {
  const parsed = SeedFile.safeParse(json);
  if (!parsed.success) {
    throw new SeedValidationError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const seed = parsed.data;
  const problems: string[] = [];
  const hosts = new Set<string>();
  for (const d of seed.allowlisted_domains) {
    if (hosts.has(d.host)) problems.push(`duplicate allowlisted host ${d.host}`);
    hosts.add(d.host);
    const verdict = validateAllowlistHost(d.host, policy.host);
    if (!verdict.ok) problems.push(`allowlisted host ${d.host} refused by the host policy: ${verdict.code}`);
  }
  const allowlist = new DomainAllowlist(seed.allowlisted_domains, policy.allowlist ?? {});
  const keys = new Set<string>();
  for (const t of seed.crawl_targets) {
    if (keys.has(t.target_key)) problems.push(`duplicate target_key ${t.target_key}`);
    keys.add(t.target_key);
    for (const u of t.seed_urls) {
      const url = parseHttpUrl(u);
      if (!url || !allowlist.allows(url)) problems.push(`${t.target_key}: seed URL not on allowlist: ${u}`);
    }
  }
  if (problems.length > 0) throw new SeedValidationError(problems);
  return seed;
}

export async function readSeedFile(path: string, policy: SeedPolicy): Promise<SeedFile> {
  if (!isAbsolute(path)) throw new SeedValidationError([`seed file path must be absolute: ${path}`]);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new SeedValidationError([
      `cannot read seed file ${path}: ${error instanceof Error ? error.message : ''}`,
    ]);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SeedValidationError([`seed file is not valid JSON: ${path}`]);
  }
  return parseSeed(json, policy);
}

/** Idempotent upsert of allowlist + targets (existing targets keep their id). */
export function applySeed(
  repo: Pick<WikiRepository, 'upsertSeed'>,
  seed: SeedFile,
  ids: IdGen,
): Promise<{ allowlistUpserted: number; targetsUpserted: number }> {
  return repo.upsertSeed(
    seed.allowlisted_domains,
    seed.crawl_targets.map((t) => ({ ...t, id: ids.next() })),
  );
}
