#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { AdmissionSeason, WikiLayer } from '@prometheus/contracts';
import { loadAiConfig, loadCacheConfig, loadWikiCuratorConfig } from '@prometheus/config';
import {
  loadDomainAllowlist,
  openCrawlSession,
  openCurator,
  openDurableCurator,
  openModelRouter,
  openRequestServices,
  openRuntime,
  openWikiServices,
  type CuratorRuntime,
} from './bootstrap.js';
import { DomainAllowlist } from './crawler/allowlist.js';
import { evaluateLiveAgainstGolden, type LiveEvalTarget } from './curator/eval-live.js';
import { importGolden, readGoldenPlan } from './curator/golden-importer.js';
import type { GoldenPlan } from './curator/golden-mapping.js';
import { citationAllowlistReport, goldenProvenanceReport } from './curator/golden-provenance.js';
import { layerForHint } from './curator/layers.js';
import { logEvent } from './curator/log.js';
import { unquarantine, validateUnquarantineRequest } from './curator/unquarantine.js';
import type { BaselineTargetSpec } from './curator/workflows.js';
import { runCrawlBatch } from './ops/crawl-batch.js';
import { revalidateQuarantined, validateRevalidateRequest } from './ops/revalidate-quarantined.js';
import { VerifyRequestServer } from './ops/verify-requests.js';
import { KyselyVerifyRequestSource } from './persistence/kysely-verify-request-source.js';
import { applySeed, readSeedFile, seedPolicyFor } from './seed/seed.js';

const USAGE = `usage:
  wiki-curator seed           --file <absolute path to seed-targets-v1.0 JSON>
  wiki-curator crawl          --target <target_key> | --all
  wiki-curator import-golden  --file <absolute path to a wiki-v2.0 golden JSON>
  wiki-curator verify-target  --target <target_key> [--node-key <key>] [--season <YYYY-FALL>]
  wiki-curator build-baseline --season <YYYY-FALL> --batch <id> (--target <target_key> | --all)
  wiki-curator golden-provenance-report [--fixture <abs golden JSON> ...] [--seed <abs seed JSON>]
                              (default: both vault golden fixtures + the vault seed allowlist)
  wiki-curator unquarantine   --layer <LAYER> --node <KEY> [--season <SEASON>] --depth <DEEP_VERIFIED|BASELINE>
                              [--activate] --actor <admin_handle> --reason "<>= 20 chars>"
  wiki-curator serve-verify-requests [--once]
                              (long-running: starts WF-03 for the BASELINE nodes the core's Blueprint compiler waits on)
  wiki-curator serve-requests [--once]
                              (long-running: re-verifies and applies the backoffice requests, then drives the queued crawl runs)
  wiki-curator revalidate-quarantined --actor <admin_handle> --reason "<>= 10 chars>" [--layer <LAYER>]
                              [--node-id <KEY>] [--season <YYYY-FALL>] [--dry-run]
  wiki-curator eval-wiki-live [--target <program target_key>]   (AI_MODE=live only; dry run, writes nothing)`;

class UsageError extends Error {
  override readonly name = 'UsageError';
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: [...rest],
    options: {
      file: { type: 'string' },
      target: { type: 'string' },
      all: { type: 'boolean', default: false },
      season: { type: 'string' },
      batch: { type: 'string' },
      'node-key': { type: 'string' },
      fixture: { type: 'string', multiple: true },
      seed: { type: 'string' },
      layer: { type: 'string' },
      node: { type: 'string' },
      depth: { type: 'string' },
      activate: { type: 'boolean', default: false },
      actor: { type: 'string' },
      reason: { type: 'string' },
      once: { type: 'boolean', default: false },
      'node-id': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });

  if (command === 'seed') {
    if (!values.file) throw new UsageError('seed requires --file');
    const config = loadWikiCuratorConfig(process.env);
    // validate (same port policy as the crawler) before touching the database
    const seed = await readSeedFile(values.file, seedPolicyFor(config));
    const runtime = await openRuntime(config);
    try {
      const result = await applySeed(runtime.repo, seed, runtime.ids);
      console.log(JSON.stringify({ command: 'seed', file: values.file, ...result }));
    } finally {
      await runtime.close();
    }
    return;
  }

  if (command === 'crawl') {
    if (!values.target === !values.all)
      throw new UsageError('crawl requires exactly one of --target or --all');
    const runtime = await openRuntime(loadWikiCuratorConfig(process.env));
    const session = await openCrawlSession(runtime);
    try {
      let targets;
      if (values.target) {
        const one = await runtime.repo.findTargetByKey(values.target);
        if (!one) throw new UsageError(`unknown target_key ${values.target}`);
        targets = [one];
      } else {
        targets = await runtime.repo.listActiveTargets();
      }
      const summary = await runCrawlBatch(
        targets,
        (t) => session.runner.crawl(t),
        (line) => console.log(JSON.stringify(line)),
      );
      console.log(JSON.stringify({ command: 'crawl', ...summary }));
      if (summary.failed > 0) process.exitCode = 1;
    } finally {
      await session.close();
      await runtime.close();
    }
    return;
  }

  if (command === 'golden-provenance-report') {
    // pure: maps the fixtures and reports every uncited required value with its basis (no database)
    const files = values.fixture ?? defaultGoldenFiles();
    for (const f of files) if (!isAbsolute(f)) throw new UsageError(`--fixture must be absolute: ${f}`);
    const plans = await Promise.all(files.map((f) => readGoldenPlan(f)));
    const seedPath = values.seed ?? defaultVaultFile('seed-5country-targets.json');
    if (!isAbsolute(seedPath)) throw new UsageError(`--seed must be absolute: ${seedPath}`);
    const allowlist = new DomainAllowlist(
      (await readSeedFile(seedPath, seedPolicyFor(loadWikiCuratorConfig(process.env)))).allowlisted_domains,
    );
    const report = goldenProvenanceReport(plans);
    const citations = citationAllowlistReport(plans, (url) => allowlist.allows(url));
    console.log(JSON.stringify({ ...report, citationAllowlist: citations }, null, 2));
    // ENG-T3 Gate 8: 0 FIXTURE_VALUE_UNCITED (Q1/B4) and 100% allowlisted citation hosts (Q4)
    if (report.totals.FIXTURE_VALUE_UNCITED > 0 || citations.failing.length > 0) process.exitCode = 1;
    return;
  }

  if (command === 'import-golden') {
    if (!values.file || !isAbsolute(values.file))
      throw new UsageError('import-golden requires an absolute --file');
    // map + validate (and fail on any TODO_RULING) before opening a single connection
    const plan = await readGoldenPlan(values.file);
    await withWiki(async (runtime, services) => {
      const allowlist = await loadDomainAllowlist(runtime);
      const result = await importGolden(
        { ...services, clock: runtime.clock, isAllowlisted: (url) => allowlist.allows(url) },
        plan,
      );
      console.log(
        JSON.stringify({
          command: 'import-golden',
          file: result.file,
          compiledKey: result.compiledKey,
          nodes: result.nodes,
          cards: result.cards.map((c) => ({ kind: c.kind, nodeId: c.node_id, estTokens: c.est_tokens })),
          lockConflicts: result.lockConflicts,
        }),
      );
    });
    return;
  }

  if (command === 'verify-target') {
    if (!values.target) throw new UsageError('verify-target requires --target');
    const targetKey = values.target;
    await withWiki(async (runtime, services) => {
      const target = await runtime.repo.findTargetByKey(targetKey);
      if (!target) throw new UsageError(`unknown target_key ${targetKey}`);
      const layer = layerForHint(target.layerHint);
      // HIGH-2: the node is bound to the target (PROGRAM: its key) or named by ops (--node-key); never by a model
      const nodeKey = bindNodeKey(layer, targetKey, values['node-key']);
      const season = AdmissionSeason.parse(values.season ?? nodeKey.slice(nodeKey.lastIndexOf(':') + 1));
      const router = await openModelRouter(runtime, loadAiConfig(process.env));
      const durable = await openDurableCurator(runtime, services, router);
      try {
        const existing = await services.layers.findNode(layer, nodeKey);
        const result = await durable.workflows.verify(
          { layer, nodeKey, season, targetKey, countryIso2: target.countryIso2 },
          existing?.version ?? 0,
        );
        console.log(JSON.stringify({ command: 'verify-target', ...result, cards: result.cards.length }));
        if (result.status === 'ABORTED') process.exitCode = 1;
      } finally {
        await durable.close();
      }
    });
    return;
  }

  if (command === 'build-baseline') {
    if (!values.season || !values.batch) throw new UsageError('build-baseline requires --season and --batch');
    if (!values.target === !values.all)
      throw new UsageError('build-baseline requires exactly one of --target or --all');
    const season = AdmissionSeason.parse(values.season);
    const batch = values.batch;
    await withWiki(async (runtime, services) => {
      const rows = values.target
        ? [await runtime.repo.findTargetByKey(values.target)].filter((t) => t !== undefined)
        : await runtime.repo.listActiveTargets();
      if (rows.length === 0) throw new UsageError('no crawl targets selected');
      const specs: BaselineTargetSpec[] = rows.map((t) => {
        const layer = layerForHint(t.layerHint);
        // a single explicit target may carry an ops-supplied --node-key; unbound targets are skipped by WF-19
        const opsKey = values.target === undefined ? undefined : values['node-key'];
        const nodeKey =
          layer === 'PROGRAM_SPEC' || opsKey !== undefined ? bindNodeKey(layer, t.targetKey, opsKey) : null;
        return { targetKey: t.targetKey, layer, nodeKey, countryIso2: t.countryIso2 };
      });
      const router = await openModelRouter(runtime, loadAiConfig(process.env));
      const durable = await openDurableCurator(runtime, services, router);
      try {
        const result = await durable.workflows.baseline(season, batch, specs);
        console.log(JSON.stringify({ command: 'build-baseline', ...result }));
        if (result.targets.some((t) => t.status === 'ABORTED')) process.exitCode = 1;
      } finally {
        await durable.close();
      }
    });
    return;
  }

  if (command === 'unquarantine') {
    const layer = WikiLayer.safeParse(values.layer);
    if (!layer.success || values.node === undefined)
      throw new UsageError('unquarantine requires --layer and --node');
    const depth = values.depth;
    if (depth !== 'DEEP_VERIFIED' && depth !== 'BASELINE') {
      throw new UsageError('unquarantine requires --depth DEEP_VERIFIED|BASELINE');
    }
    const actor = values.actor ?? '';
    const reason = values.reason ?? '';
    validateUnquarantineRequest({ actor, reason }); // before opening any connection
    const nodeKey = values.node;
    const season = AdmissionSeason.parse(values.season ?? nodeKey.slice(nodeKey.lastIndexOf(':') + 1));
    await withWiki(async (runtime, services) => {
      const result = await unquarantine(
        { ...services, clock: runtime.clock },
        { layer: layer.data, nodeKey, season, depth, activate: values.activate, actor, reason },
      );
      console.log(JSON.stringify({ command: 'unquarantine', ...result, cards: result.cards.length }));
    });
    return;
  }

  if (command === 'serve-verify-requests') {
    await withWiki(async (runtime, services) => {
      const router = await openModelRouter(runtime, loadAiConfig(process.env));
      const durable = await openDurableCurator(runtime, services, router);
      const once = values.once;
      const server = new VerifyRequestServer({
        source: new KyselyVerifyRequestSource(runtime.db),
        layers: services.layers,
        targets: runtime.repo,
        // `--once` waits for each run (an IT / a manual drain); the server never waits: DBOS dedupe is the single-flight
        start: async (target, version) => {
          if (!once) return durable.workflows.startVerify(target, version);
          await durable.workflows.verify(target, version);
          return { outcome: 'STARTED' };
        },
        log: logEvent,
      });
      try {
        if (once) {
          console.log(JSON.stringify({ command: 'serve-verify-requests', ...(await server.tick()) }));
          return;
        }
        const stop = new AbortController();
        process.once('SIGINT', () => stop.abort());
        process.once('SIGTERM', () => stop.abort());
        await server.serve(stop.signal);
      } finally {
        await durable.close();
      }
    });
    return;
  }

  if (command === 'serve-requests') {
    await withWiki(async (runtime, services) => {
      const router = await openModelRouter(runtime, loadAiConfig(process.env));
      const durable = await openDurableCurator(runtime, services, router);
      try {
        const { processor, executor } = openRequestServices(runtime, services, durable);
        const tick = async () => ({ inbox: await processor.tick(), runs: await executor.tick() });
        if (values.once) {
          console.log(JSON.stringify({ command: 'serve-requests', ...(await tick()) }));
          return;
        }
        const stop = new AbortController();
        process.once('SIGINT', () => stop.abort());
        process.once('SIGTERM', () => stop.abort());
        while (!stop.signal.aborted) {
          try {
            await tick();
          } catch (error) {
            logEvent({
              event: 'WIKI_REQUEST_TICK_FAILED',
              severity: 'P1',
              error: error instanceof Error ? error.name : 'unknown',
            });
          }
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
      } finally {
        await durable.close();
      }
    });
    return;
  }

  if (command === 'revalidate-quarantined') {
    const actor = values.actor ?? '';
    const reason = values.reason ?? '';
    validateRevalidateRequest({ actor, reason }); // before opening any connection
    const layer = values.layer === undefined ? undefined : WikiLayer.safeParse(values.layer);
    if (layer !== undefined && !layer.success) throw new UsageError('--layer is not a wiki layer');
    const dryRun = values['dry-run'];
    const request = {
      actor,
      reason,
      dryRun,
      ...(layer === undefined ? {} : { layer: layer.data }),
      ...(values['node-id'] === undefined ? {} : { nodeKey: values['node-id'] }),
      ...(values.season === undefined ? {} : { season: AdmissionSeason.parse(values.season) }),
    };
    await withWiki(async (runtime, services) => {
      // a dry run needs no model router and no durable runtime
      const durable = dryRun
        ? undefined
        : await openDurableCurator(
            runtime,
            services,
            await openModelRouter(runtime, loadAiConfig(process.env)),
          );
      try {
        const lines = await revalidateQuarantined(
          {
            layers: services.layers,
            targets: runtime.repo,
            verify: (target, version) =>
              durable === undefined
                ? Promise.reject(new UsageError('unreachable: no durable runtime on a dry run'))
                : durable.workflows.verify(target, version),
            log: logEvent,
          },
          request,
        );
        for (const line of lines) console.log(JSON.stringify({ command: 'revalidate-quarantined', ...line }));
        if (lines.some((l) => l.outcome === 'FAILED')) process.exitCode = 1;
      } finally {
        await durable?.close();
      }
    });
    return;
  }

  if (command === 'eval-wiki-live') {
    if (process.env['AI_MODE'] !== 'live') {
      throw new UsageError('eval-wiki-live is a manual benchmark: set AI_MODE=live');
    }
    const plans = await Promise.all(defaultGoldenFiles().map((f) => readGoldenPlan(f)));
    const targets = liveEvalTargets(plans).filter(
      (t) => values.target === undefined || t.targetKey === values.target,
    );
    await withWiki(async (runtime, services) => {
      const router = await openModelRouter(runtime, loadAiConfig(process.env));
      const curator = await openCurator(runtime, services, router);
      const runId = runtime.ids.next();
      for (const t of targets) {
        console.log(
          JSON.stringify({
            command: 'eval-wiki-live',
            ...(await evaluateLiveAgainstGolden(curator, plans, t, runId)),
          }),
        );
      }
    });
    return;
  }

  throw new UsageError(`unknown command ${command ?? ''}`);
}

/** PROGRAM targets are keyed like their node; other layers need an ops-supplied key. */
function bindNodeKey(layer: string, targetKey: string, opsKey: string | undefined): string {
  if (layer === 'PROGRAM_SPEC') {
    if (opsKey !== undefined && opsKey !== targetKey) {
      throw new UsageError(`PROGRAM targets are bound to their own key ${targetKey}`);
    }
    return targetKey;
  }
  if (opsKey === undefined) throw new UsageError(`${layer} targets need an ops-supplied --node-key`);
  return opsKey;
}

function defaultVaultFile(name: string): string {
  const vault = process.env['PROMETHEUS_VAULT_DIR'];
  if (vault === undefined || !isAbsolute(vault)) {
    throw new UsageError('this command needs explicit absolute files or an absolute PROMETHEUS_VAULT_DIR');
  }
  return join(vault, 'engineering', 'fixtures', name);
}

function defaultGoldenFiles(): string[] {
  return ['golden-polimi-msc-cse-2027.json', 'golden-wut-bsc-cs-2027.json'].map((f) => defaultVaultFile(f));
}

/** The golden plans' DEEP_VERIFIED program specs (PROGRAM crawl targets are keyed like their node). */
function liveEvalTargets(plans: readonly GoldenPlan[]): LiveEvalTarget[] {
  return plans.flatMap((p) => {
    const uni = p.nodes.find((u) => u.layer === 'UNIVERSITY');
    const country = uni?.fields['country_iso2'];
    return p.nodes
      .filter((n) => n.layer === 'PROGRAM_SPEC' && n.depth === 'DEEP_VERIFIED')
      .map((n) => ({
        targetKey: n.nodeKey,
        nodeKey: n.nodeKey,
        layer: n.layer,
        season: p.season,
        countryIso2: typeof country === 'string' ? country : '',
      }));
  });
}

async function withWiki(
  work: (runtime: CuratorRuntime, services: ReturnType<typeof openWikiServices>) => Promise<void>,
): Promise<void> {
  const runtime = await openRuntime(loadWikiCuratorConfig(process.env));
  const services = openWikiServices(runtime, loadCacheConfig(process.env));
  try {
    await work(runtime, services);
  } finally {
    await services.close();
    await runtime.close();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError) console.error(`${error.message}\n${USAGE}`);
  else console.error(error instanceof Error ? `${error.name}: ${error.message}` : error);
  process.exitCode = 1;
});
