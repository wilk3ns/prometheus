import { ApiError, type STEP_UP_ACTIONS, type StepUpActionName } from '@prometheus/contracts';
import type { z } from 'zod';
import type { ActionOutcome } from '../app/action-runner.js';
import type { BreakerClearService } from '../app/breaker-clear-service.js';
import type { FlagService } from '../app/flag-service.js';
import type { CrawlerAdminReadPort } from '../app/ops-ports.js';
import type { AdminTx } from '../app/ports.js';
import type { RolePermissionService } from '../app/role-permission-service.js';
import type { WikiRequestService } from '../app/wiki-request-service.js';
import type { AdminRouteId } from '../domain/permissions.js';
import type { ActionCtx, AdminRouteHandler } from './admin-route-table.js';

export interface ControlHandlerDeps {
  readonly rolePermissions: RolePermissionService;
  readonly flags: FlagService;
  readonly breakers: BreakerClearService;
  readonly wiki: WikiRequestService;
  readonly crawler: CrawlerAdminReadPort;
}

type Payload<A extends StepUpActionName> = z.output<(typeof STEP_UP_ACTIONS)[A]['payload']>;

/** A step-up mutation typed by its action's schema; `successStatus` is the HTTP status of the accepted answer. */
function mutation<A extends StepUpActionName>(
  _action: A,
  work: (tx: AdminTx, input: Payload<A>, ctx: ActionCtx) => Promise<ActionOutcome<unknown>>,
  successStatus: 200 | 202 = 200,
): AdminRouteHandler {
  return { kind: 'MUTATION', successStatus, work: (tx, input, ctx) => work(tx, input as Payload<A>, ctx) };
}

type ControlId =
  | 'ROLE_PERMISSIONS_GET'
  | 'ROLE_PERMISSION_PUT'
  | 'ROLE_PERMISSIONS_RESET'
  | 'FLAG_SET'
  | 'BREAKER_CLEAR'
  | 'WIKI_NODE_EDIT'
  | 'WIKI_QUARANTINE_RELEASE'
  | 'WIKI_QUARANTINE_SET'
  | 'WIKI_SCHEMA_DECISION'
  | 'UNIVERSITY_DISPLAY_NAMES_EDIT'
  | 'WIKI_REQUEST_STATUS'
  | 'WIKI_ALLOWLIST_LIST'
  | 'WIKI_ALLOWLIST_UPSERT'
  | 'WIKI_CRAWL_TARGETS_LIST'
  | 'WIKI_CRAWL_TARGET_UPSERT'
  | 'WIKI_CRAWL_RUNS_LIST'
  | 'WIKI_CRAWL_TRIGGER'
  | 'WIKI_SEASONAL_BUILD';

/**
 * The handlers of the founder-facing controls: the permission table, the feature flags, the Wiki Studio requests and the crawler / seed / allow-list controls.
 * A Wiki or crawler mutation is a REQUEST to the curator (202): the ops-api stores the signed payload and its proof, and the wiki-curator, the only writer of the
 * Wiki, re-verifies both independently (ADR-020).
 */
export function controlHandlers(d: ControlHandlerDeps): Record<ControlId, AdminRouteHandler> {
  const enqueue =
    <A extends StepUpActionName>(action: A) =>
    async (tx: AdminTx, input: Payload<A>, ctx: ActionCtx): Promise<ActionOutcome<unknown>> => {
      if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
      return d.wiki.enqueue(tx, ctx.principal, ctx.stepUp, action, input);
    };
  const needProof = (ctx: ActionCtx) => {
    if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
    return ctx.stepUp;
  };
  return {
    ROLE_PERMISSIONS_GET: {
      kind: 'READ',
      query: async (tx) => ({ result: await d.rolePermissions.list(tx.scope) }),
    },
    ROLE_PERMISSION_PUT: mutation('ROLE_PERMISSION_SET', (tx, input, ctx) =>
      d.rolePermissions.put(tx, ctx.principal, needProof(ctx), input, ctx.pathParams['capability'] ?? ''),
    ),
    ROLE_PERMISSIONS_RESET: mutation('ROLE_PERMISSIONS_RESET', (tx, input, ctx) =>
      d.rolePermissions.reset(tx, ctx.principal, needProof(ctx), input),
    ),
    FLAG_SET: {
      kind: 'MUTATION',
      work: (tx, input, ctx) =>
        d.flags.apply(
          tx,
          ctx.principal,
          input as Payload<'FLAG_SET'> | Payload<'CRAWLER_PAUSE_SET'>,
          ctx.pathParams['flagKey'] ?? '',
        ),
    },
    BREAKER_CLEAR: mutation('BREAKER_CLEAR', (tx, input, ctx) =>
      d.breakers.clear(tx, ctx.principal, needProof(ctx), input, ctx.pathParams['breakerId'] ?? ''),
    ),
    WIKI_NODE_EDIT: mutation('WIKI_HUMAN_EDIT', enqueue('WIKI_HUMAN_EDIT'), 202),
    WIKI_QUARANTINE_RELEASE: mutation('WIKI_UNQUARANTINE', enqueue('WIKI_UNQUARANTINE'), 202),
    WIKI_QUARANTINE_SET: mutation('WIKI_MANUAL_QUARANTINE', enqueue('WIKI_MANUAL_QUARANTINE'), 202),
    WIKI_SCHEMA_DECISION: mutation('WIKI_SCHEMA_DECISION', enqueue('WIKI_SCHEMA_DECISION'), 202),
    UNIVERSITY_DISPLAY_NAMES_EDIT: mutation(
      'WIKI_DISPLAY_NAMES_EDIT',
      enqueue('WIKI_DISPLAY_NAMES_EDIT'),
      202,
    ),
    WIKI_REQUEST_STATUS: {
      kind: 'READ',
      query: async (tx, ctx) => ({
        result: await d.wiki.status(tx.scope, ctx.pathParams['requestId'] ?? ''),
      }),
    },
    WIKI_ALLOWLIST_LIST: {
      kind: 'READ',
      query: async (tx) => ({
        result: {
          hosts: (await d.crawler.allowlist(tx.scope)).map((r) => ({
            host: r.host,
            country_iso2: r.countryIso2,
            org_kind: r.orgKind,
            allow_subdomains: r.allowSubdomains,
            default_fetch_mode: r.defaultFetchMode,
            active: r.active,
            notes: r.notes,
            updated_at: r.updatedAt,
          })),
        },
      }),
    },
    WIKI_ALLOWLIST_UPSERT: mutation('WIKI_ALLOWLIST_UPSERT', enqueue('WIKI_ALLOWLIST_UPSERT'), 202),
    WIKI_CRAWL_TARGETS_LIST: {
      kind: 'READ',
      query: async (tx) => ({
        result: {
          targets: (await d.crawler.targets(tx.scope)).map((t) => ({
            target_key: t.targetKey,
            country_iso2: t.countryIso2,
            layer_hint: t.layerHint,
            seed_urls: t.seedUrls,
            max_depth: t.maxDepth,
            max_pages: t.maxPages,
            active: t.active,
            bound_layer: t.boundLayer,
            bound_node_key: t.boundNodeKey,
            season: t.season,
            last_crawled_at: t.lastCrawledAt,
            updated_at: t.updatedAt,
            latest_snapshot:
              t.latestSnapshot === null
                ? null
                : {
                    fetched_at: t.latestSnapshot.fetchedAt,
                    http_status: t.latestSnapshot.httpStatus,
                    error_code: t.latestSnapshot.errorCode,
                  },
            latest_run:
              t.latestRun === null
                ? null
                : { status: t.latestRun.status, mode: t.latestRun.mode, finished_at: t.latestRun.finishedAt },
          })),
        },
      }),
    },
    WIKI_CRAWL_TARGET_UPSERT: mutation('WIKI_CRAWL_TARGET_UPSERT', enqueue('WIKI_CRAWL_TARGET_UPSERT'), 202),
    WIKI_CRAWL_RUNS_LIST: {
      kind: 'READ',
      query: async (tx) => ({
        result: {
          runs: (await d.crawler.runs(tx.scope, 50)).map((r) => ({
            id: r.id,
            run_kind: r.runKind,
            mode: r.mode,
            target_key: r.targetKey,
            country_iso2: r.countryIso2,
            season: r.season,
            status: r.status,
            error_code: r.errorCode,
            counts: r.counts,
            started_at: r.startedAt,
            finished_at: r.finishedAt,
            created_at: r.createdAt,
          })),
        },
      }),
    },
    WIKI_CRAWL_TRIGGER: mutation('WIKI_CRAWL_TRIGGER', enqueue('WIKI_CRAWL_TRIGGER'), 202),
    WIKI_SEASONAL_BUILD: mutation('WIKI_SEASONAL_BUILD', enqueue('WIKI_SEASONAL_BUILD'), 202),
  } satisfies Record<ControlId, AdminRouteHandler> & Partial<Record<AdminRouteId, AdminRouteHandler>>;
}
