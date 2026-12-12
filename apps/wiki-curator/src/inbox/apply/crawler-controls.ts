import {
  WikiAllowlistUpsertPayload,
  WikiCrawlTargetUpsertPayload,
  WikiCrawlTriggerPayload,
  WikiSeasonalBuildPayload,
} from '@prometheus/contracts';
import { checkAllowlistUpsert, checkCrawlTargetSeeds } from '@prometheus/kernel';
import { invalid, noop, type ApplyContext, type ApplyResult } from './result.js';

/**
 * The four crawler actions of the backoffice (option-B memo section 3). The host policy and the seed-URL policy run HERE again, on the stored payload, before
 * anything is written: the ops-api's 422 is a courtesy, this is the boundary (a compromised ops-api cannot widen the allow-list or seed a host it was not given).
 * Admission of a manual run (cooldown, daily cap, single flight) is decided here, at the trigger; concurrency and the kill switch are the executor's.
 */
export const MANUAL_CRAWL_COOLDOWN_MS = 15 * 60 * 1000;
export const MANUAL_CRAWL_TRIGGERS_PER_UTC_DAY = 25;

const startOfUtcDay = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

export async function applyAllowlistUpsert(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiAllowlistUpsertPayload.safeParse(c.row.payload);
  if (!parsed.success) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  // switching a listed host OFF is checked for syntax only (a later Public Suffix List must not make a listed host impossible to deactivate)
  const listed = (await c.tx.loadAllowlist()).some((e) => e.host === p.host);
  const verdict = checkAllowlistUpsert(p, c.policy, listed);
  if (!verdict.ok) return invalid(verdict.code);
  const result = await c.tx.upsertAllowlist({
    host: p.host,
    country_iso2: p.country_iso2,
    org_kind: p.org_kind,
    allow_subdomains: p.allow_subdomains,
    default_fetch_mode: p.default_fetch_mode,
    active: p.active,
    ...(p.notes === undefined ? {} : { notes: p.notes }),
  });
  if (result === 'UNCHANGED') return noop;
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'ALLOWLIST_UPSERT',
      after: { host: p.host, active: p.active, allow_subdomains: p.allow_subdomains },
    },
  };
}

export async function applyCrawlTargetUpsert(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiCrawlTargetUpsertPayload.safeParse(c.row.payload);
  if (!parsed.success) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  const entries = await c.tx.loadAllowlist();
  const verdict = checkCrawlTargetSeeds(p, entries, c.policy);
  if (!verdict.ok) return invalid(verdict.code);
  const result = await c.tx.upsertCrawlTarget({
    targetKey: p.target_key,
    countryIso2: p.country_iso2,
    layerHint: p.layer_hint,
    seedUrls: p.seed_urls,
    maxDepth: p.max_depth,
    maxPages: p.max_pages,
    active: p.active,
    boundLayer: p.bound_layer ?? null,
    boundNodeKey: p.bound_node_key ?? null,
    season: p.season ?? null,
  });
  if (result === 'UNCHANGED') return noop;
  return {
    kind: 'APPLIED',
    receipt: { action: 'CRAWL_TARGET_UPSERT', after: { target_key: p.target_key, active: p.active } },
  };
}

export async function applyCrawlRunTrigger(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiCrawlTriggerPayload.safeParse(c.row.payload);
  if (!parsed.success || c.admin === null) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  const target = await c.tx.findActiveCrawlTarget(p.target_key);
  if (target === undefined) return invalid('TARGET_UNKNOWN');
  // single flight: a run of this target is already queued or running. Only a run of the SAME mode is what this request asked for; another mode is refused, not swallowed
  const active = await c.tx.activeRun({ runKind: 'CRAWL_TARGET', targetKey: p.target_key });
  if (active !== undefined) return active.mode === p.mode ? noop : invalid('RUN_ACTIVE');
  const last = await c.tx.lastStartedRun(p.target_key);
  if (last !== undefined && c.now.getTime() - last.getTime() < MANUAL_CRAWL_COOLDOWN_MS)
    return invalid('COOLDOWN_ACTIVE');
  if ((await c.tx.manualTriggersSince(startOfUtcDay(c.now))) >= MANUAL_CRAWL_TRIGGERS_PER_UTC_DAY)
    return invalid('DAILY_TRIGGER_CAP');
  const inserted = await c.tx.insertCrawlRun({
    requestId: c.row.id,
    runKind: 'CRAWL_TARGET',
    mode: p.mode,
    targetKey: p.target_key,
    countryIso2: target.countryIso2,
    season: p.season ?? null,
    adminId: c.admin.id,
  });
  if (!inserted) return noop;
  return {
    kind: 'APPLIED',
    receipt: { action: 'CRAWL_RUN_TRIGGER', after: { target_key: p.target_key, mode: p.mode } },
  };
}

export async function applySeasonalBuild(c: ApplyContext): Promise<ApplyResult> {
  const parsed = WikiSeasonalBuildPayload.safeParse(c.row.payload);
  if (!parsed.success || c.admin === null) return invalid('PAYLOAD_SCHEMA');
  const p = parsed.data;
  const inserted = await c.tx.insertCrawlRun({
    requestId: c.row.id,
    runKind: 'SEASONAL_BUILD',
    mode: 'SEASONAL_BASELINE',
    targetKey: null,
    countryIso2: p.country_iso2 ?? null,
    season: p.season,
    adminId: c.admin.id,
  });
  if (!inserted) return noop;
  return {
    kind: 'APPLIED',
    receipt: {
      action: 'SEASONAL_BUILD_TRIGGER',
      after: { season: p.season, country_iso2: p.country_iso2 ?? null },
    },
  };
}
