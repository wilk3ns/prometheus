import { pgUrlSslQuery, type AiConfig, type CacheConfig, type WikiCuratorConfig } from '@prometheus/config';
import { buildAdapters, KyselyEconomics, ModelRouter } from '@prometheus/ai';
import type { Database } from '@prometheus/db';
import { ValkeyCacheAdapter } from '@prometheus/infra-adapters/valkey';
import type { BlobStorePort, SecretsPort } from '@prometheus/infra-ports';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { createUuidV7Generator, systemClock, type ClockPort, type IdGen } from '@prometheus/kernel';
import type { CuratorInfra } from './composition/infra.js';
import { DomainAllowlist } from './crawler/allowlist.js';
import { GuardedHttpClient } from './crawler/guarded-http.js';
import { CrawlRunner } from './crawler/crawl-runner.js';
import { KeywordLinkSelector } from './crawler/link-selector.js';
import { CrawlPoliteness, PoliteHttpFetcher, PoliteJsRenderer } from './crawler/politeness.js';
import {
  ExtractionSandbox,
  SandboxedHtmlExtractor,
  SandboxedPdfExtractor,
} from './crawler/extraction-sandbox.js';
import { RequestGuard } from './crawler/request-guard.js';
import { SnapshotStore } from './crawler/snapshot-store.js';
import { UndiciHttpFetcher } from './crawler/tier1-http.js';
import { PlaywrightJsRenderer } from './crawler/tier2-playwright.js';
import { Materializer, SliceCardCache } from './curator/materializer.js';
import { DualPassCurator } from './curator/pipeline.js';
import { logEvent } from './curator/log.js';
import { InboxProcessor } from './inbox/request-processor.js';
import { CrawlRunExecutor, type CrawlRunWork } from './ops/crawl-run-executor.js';
import { CrawlRunGate } from './ops/crawl-run-gate.js';
import { serveLoops, type ServeLoops } from './ops/serve-loops.js';
import { VerifyRequestServer } from './ops/verify-requests.js';
import { KyselyCrawlRunStore } from './persistence/kysely-crawl-run-store.js';
import { KyselyInboxStore } from './persistence/kysely-inbox-store.js';
import { KyselyVerifyRequestSource } from './persistence/kysely-verify-request-source.js';
import { launchDurable, shutdownDurable } from './curator/durable.js';
import { registerCuratorWorkflows, type BaselineGate, type CuratorWorkflows } from './curator/workflows.js';
import {
  KyselyWikiLayerRepository,
  KyselySnapshotReader,
} from './persistence/kysely-wiki-layer-repository.js';
import { KyselyWikiRepository } from './persistence/kysely-wiki-repository.js';
import type { WikiLayerRepository } from './persistence/wiki-layer-repository.js';
import type { WikiRepository } from './persistence/wiki-repository.js';

/** Wiring of the wiki-curator over an opened {@link CuratorInfra}. The adapters are chosen by `composition/dev.ts` or `composition/prod.ts`, never here. */

export interface CuratorRuntime {
  readonly db: Database;
  readonly repo: WikiRepository;
  readonly blobs: BlobStorePort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: WikiCuratorConfig;
  readonly secrets: SecretsPort;
  close(): Promise<void>;
}

export function assembleRuntime(config: WikiCuratorConfig, infra: CuratorInfra): CuratorRuntime {
  const { db, blobs, secrets } = infra;
  const clock = systemClock;
  return {
    db,
    repo: new KyselyWikiRepository(db),
    blobs,
    ids: createUuidV7Generator(clock),
    clock,
    config,
    secrets,
    async close() {
      blobs.destroy();
      await db.destroy();
    },
  };
}

/** Wiki-v2.0 services (layer repository, materializer, Valkey card cache) over an open runtime. */
export interface WikiServices {
  readonly layers: WikiLayerRepository;
  readonly materializer: Materializer;
  readonly cards: SliceCardCache;
  close(): Promise<void>;
}

export function openWikiServices(runtime: CuratorRuntime, cache: CacheConfig): WikiServices {
  const valkey = new ValkeyCacheAdapter(cache.valkeyUrl, cache.valkeyCaPath);
  return {
    layers: new KyselyWikiLayerRepository(runtime.db, runtime.ids),
    materializer: new Materializer(),
    cards: new SliceCardCache(valkey),
    close: () => valkey.close(),
  };
}

/** The cross-family ModelRouter (replay by default: zero keys), metering into `econ.*` as wiki_writer. */
export async function openModelRouter(runtime: CuratorRuntime, ai: AiConfig): Promise<ModelRouter> {
  const economics = new KyselyEconomics(runtime.db, runtime.ids);
  await economics.syncRateCard('2026-01-01');
  return new ModelRouter({ adapters: await buildAdapters(ai, runtime.secrets), economics });
}

export interface DurableCurator {
  readonly workflows: CuratorWorkflows;
  close(): Promise<void>;
}

/** The stored `wiki.official_domain_allowlist` as a matcher (crawler port policy applied). */
export async function loadDomainAllowlist(runtime: CuratorRuntime): Promise<DomainAllowlist> {
  return new DomainAllowlist(await runtime.repo.loadAllowlist(), {
    nonDefaultPortHosts: new Set(runtime.config.crawler.localFixtureHosts),
  });
}

/** The dual-pass curator over the stored snapshots (no durable runtime: DBOS is added by openDurableCurator). */
export async function openCurator(
  runtime: CuratorRuntime,
  services: WikiServices,
  router: ModelRouter,
): Promise<DualPassCurator> {
  const allowlist = await loadDomainAllowlist(runtime);
  return new DualPassCurator({
    router,
    layers: services.layers,
    snapshots: new KyselySnapshotReader(runtime.db, runtime.blobs),
    isAllowlisted: (url) => allowlist.allows(url),
    materializer: services.materializer,
    clock: runtime.clock,
    useModelLinkHealer: false,
  });
}

/** The kill switch and spend gate of the crawler (`crawler.paused`, `econ.wiki_spend_gate()`), as the baseline workflow and the executor ask it. */
export function openCrawlRunGate(runtime: CuratorRuntime): CrawlRunGate {
  return new CrawlRunGate(new KyselyCrawlRunStore(runtime.db, runtime.repo));
}

export interface DurableCuratorOptions {
  /** Asked before every target of a baseline build. Only the backoffice server passes one: the operator CLI is not gated. */
  readonly baselineGate?: BaselineGate;
}

/** Registers WF-03 / WF-19 and launches DBOS (system schema `dbos`, connecting as wiki_writer). */
export async function openDurableCurator(
  runtime: CuratorRuntime,
  services: WikiServices,
  router: ModelRouter,
  options: DurableCuratorOptions = {},
): Promise<DurableCurator> {
  const curator = await openCurator(runtime, services, router);
  const workflows = registerCuratorWorkflows(curator, services.cards, options.baselineGate);
  const pg = runtime.config.postgres;
  const password = encodeURIComponent(await runtime.secrets.getSecret('wiki_writer_db_password'));
  await launchDurable({
    systemDatabaseUrl: `postgres://wiki_writer:${password}@${pg.host}:${pg.port}/${pg.database}?${pgUrlSslQuery(pg)}`,
  });
  return { workflows, close: () => shutdownDurable() };
}

export interface CrawlSession {
  readonly runner: CrawlRunner;
  readonly allowlist: DomainAllowlist;
  close(): Promise<void>;
}

/** Builds a crawl session against the allowlist as currently stored in `wiki.official_domain_allowlist`. */
export async function openCrawlSession(runtime: CuratorRuntime): Promise<CrawlSession> {
  // The local fixture exemption (empty unless INFRA_PROFILE=local + ALLOW_LOCAL_FIXTURE_HOSTS=true) is
  // host-scoped: only these hostnames may resolve to non-public addresses or use non-default ports.
  const exempt: ReadonlySet<string> = new Set(runtime.config.crawler.localFixtureHosts);
  const allowlist = new DomainAllowlist(await runtime.repo.loadAllowlist(), { nonDefaultPortHosts: exempt });
  const guard = new RequestGuard(allowlist, { nonPublicAllowedHosts: exempt }, { plainHttpHosts: exempt });
  const client = new GuardedHttpClient(guard, { userAgent: runtime.config.crawler.userAgent });
  const guardedHttp = new UndiciHttpFetcher(client);
  // Politeness (robots.txt + per-host token bucket) on every non-fixture host; robots.txt itself is
  // fetched through the same guarded Tier 1 fetcher (ENG-T2 §0 Q3).
  const politeness = new CrawlPoliteness({ robotsFetcher: guardedHttp, exemptHosts: exempt });
  const http = new PoliteHttpFetcher(guardedHttp, politeness);
  const playwright = new PlaywrightJsRenderer(client, runtime.config.crawler.userAgent);
  const renderer = new PoliteJsRenderer(playwright, politeness);
  // Extraction runs in terminable worker threads (hard wall-clock + heap limits).
  const sandbox = new ExtractionSandbox();
  const runner = new CrawlRunner({
    capture: {
      allowlist,
      http,
      renderer,
      pdf: new SandboxedPdfExtractor(sandbox),
      html: new SandboxedHtmlExtractor(sandbox, allowlist),
    },
    snapshots: new SnapshotStore(runtime.blobs, runtime.repo, runtime.ids, runtime.clock),
    selector: new KeywordLinkSelector(),
    repo: runtime.repo,
    clock: runtime.clock,
  });
  return {
    runner,
    allowlist,
    async close() {
      await renderer.close();
      await client.close();
    },
  };
}

export interface RequestServices {
  readonly processor: InboxProcessor;
  readonly executor: CrawlRunExecutor;
  readonly verify: VerifyRequestServer;
}

/**
 * The request server: the inbox processor (re-verifies and applies what the ops-api queued), the crawl-run executor (drives the runs it queued) and the verification
 * server (starts WF-03 for the BASELINE nodes the core's Blueprint compiler waits on; it never waits for a run, the deterministic workflow id is the single-flight).
 * The WebAuthn relying party is the ops one, `ops.<publicBaseDomain>` (ADR-020); a crawl gets a fresh session per target, so an allow-list change made
 * through the backoffice is in force on the very next fetch (no stale cache).
 */
export function openRequestServices(
  runtime: CuratorRuntime,
  services: WikiServices,
  durable: DurableCurator,
): RequestServices {
  const host = `ops.${runtime.config.publicBaseDomain}`;
  const work: CrawlRunWork = {
    async crawl(target, shouldContinue) {
      const session = await openCrawlSession(runtime);
      try {
        return await session.runner.crawl(target, { shouldContinue });
      } finally {
        await session.close();
      }
    },
    baseline: (season, batchId, specs) => durable.workflows.baseline(season, batchId, specs),
    async verify(target) {
      const existing = await services.layers.findNode(target.layer, target.nodeKey);
      return durable.workflows.verify(target, existing?.version ?? 0);
    },
  };
  return {
    processor: new InboxProcessor({
      store: new KyselyInboxStore(runtime.db, runtime.ids, services.materializer),
      verifier: new SimpleWebAuthnVerifier(),
      rpId: host,
      origin: `https://${host}`,
      policy: {
        publicBaseDomain: runtime.config.publicBaseDomain,
        fixtureHosts: runtime.config.crawler.localFixtureHosts,
      },
      cards: services.cards,
      now: () => runtime.clock.now(),
      log: logEvent,
    }),
    executor: new CrawlRunExecutor({
      store: new KyselyCrawlRunStore(runtime.db, runtime.repo),
      work,
      now: () => runtime.clock.now(),
      log: logEvent,
    }),
    verify: new VerifyRequestServer({
      source: new KyselyVerifyRequestSource(runtime.db),
      layers: services.layers,
      targets: runtime.repo,
      start: (target, version) => durable.workflows.startVerify(target, version),
      log: logEvent,
    }),
  };
}

export interface RequestServer extends RequestServices {
  /** What `serveRequestLoops` runs. */
  readonly loops: ServeLoops;
  close(): Promise<void>;
}

/**
 * What `serve-requests` runs, in the CLI and in production alike: ONE gated durable curator, and over it the inbox processor, the crawl-run executor and the
 * verification server.
 */
export async function openRequestServer(
  runtime: CuratorRuntime,
  services: WikiServices,
  router: ModelRouter,
): Promise<RequestServer> {
  const durable = await openDurableCurator(runtime, services, router, {
    baselineGate: openCrawlRunGate(runtime),
  });
  const requests = openRequestServices(runtime, services, durable);
  return { ...requests, loops: serveLoops(requests), close: () => durable.close() };
}
