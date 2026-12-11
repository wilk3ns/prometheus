import {
  ApiError,
  type STEP_UP_ACTIONS,
  WIKI_ACTION_KIND,
  type StepUpActionName,
  type WikiActionName,
} from '@prometheus/contracts';
import {
  checkAllowlistUpsert,
  checkCrawlTargetSeeds,
  payloadSha256,
  type CrawlerPolicyEnv,
  type CrawlerVerdict,
} from '@prometheus/kernel';
import type { z } from 'zod';
import { auditState } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import type { CrawlerAdminReadPort, CuratorInboxPort } from './ops-ports.js';
import type { AdminPrincipal, AdminTx, StepUpProof } from './ports.js';
import type { TxScope } from '@prometheus/db';

type AllowlistUpsert = z.output<(typeof STEP_UP_ACTIONS)['WIKI_ALLOWLIST_UPSERT']['payload']>;
type CrawlTargetUpsert = z.output<(typeof STEP_UP_ACTIONS)['WIKI_CRAWL_TARGET_UPSERT']['payload']>;

const isWikiAction = (name: string): name is WikiActionName => Object.hasOwn(WIKI_ACTION_KIND, name);

/** The curator is the only writer of the Wiki (ADR-020): a backoffice change is a REQUEST that carries its own proof, and the curator re-verifies it independently. */
export class WikiRequestService {
  constructor(
    private readonly inbox: CuratorInboxPort,
    private readonly crawler: CrawlerAdminReadPort,
    private readonly env: CrawlerPolicyEnv,
  ) {}

  /**
   * The fast 422 of the COMM-ARCH-T6-OPTION-B payloads (before a challenge is stored, and again inside the action's transaction). Every refusal is `VALIDATION_FAILED`
   * with the policy code in `detail`; nothing is consumed. The wiki-curator re-runs the same policy.
   */
  async check(action: StepUpActionName, payload: unknown, tx?: TxScope): Promise<void> {
    let verdict: CrawlerVerdict = { ok: true };
    if (action === 'WIKI_ALLOWLIST_UPSERT') {
      const p = payload as AllowlistUpsert;
      // deactivating a host that is already listed is checked for syntax only (the curator applies the same rule)
      const listed = (await this.crawler.allowlist(tx)).some((r) => r.host === p.host);
      verdict = checkAllowlistUpsert(p, this.env, listed);
    } else if (action === 'WIKI_CRAWL_TARGET_UPSERT') {
      const p = payload as CrawlTargetUpsert;
      const rows = await this.crawler.allowlist(tx);
      verdict = checkCrawlTargetSeeds(
        p,
        rows.map((r) => ({
          host: r.host,
          allow_subdomains: r.allowSubdomains,
          active: r.active,
          default_fetch_mode: r.defaultFetchMode,
        })),
        this.env,
      );
    } else if (action === 'WIKI_CRAWL_TRIGGER') {
      const p = payload as { readonly target_key: string };
      if (!(await this.crawler.targetExists(tx, p.target_key)))
        throw new ApiError('NOT_FOUND', 'unknown or inactive crawl target');
    }
    if (!verdict.ok) throw new ApiError('VALIDATION_FAILED', verdict.code, { status: 422 });
  }

  async enqueue(
    tx: AdminTx,
    principal: AdminPrincipal,
    proof: StepUpProof,
    action: StepUpActionName,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<ActionOutcome<{ request_id: string; status: string }>> {
    if (!isWikiAction(action)) throw new ApiError('INTERNAL');
    await this.check(action, payload, tx.scope);
    const kind = WIKI_ACTION_KIND[action];
    const str = (key: string): string | null => (typeof payload[key] === 'string' ? payload[key] : null);
    const requestId = payload['request_id'];
    const reason = payload['reason'];
    if (typeof requestId !== 'string' || typeof reason !== 'string') throw new ApiError('INTERNAL');
    const hash = payloadSha256(payload);
    const outcome = await this.inbox.enqueue(tx.scope, {
      id: requestId,
      kind,
      layer: str('layer'),
      nodeKey: str('node_key'),
      season: str('season'),
      expectedVersion: typeof payload['expected_version'] === 'number' ? payload['expected_version'] : null,
      payload,
      payloadSha256: hash,
      reason,
      adminId: principal.adminId,
      challengeSha256: proof.challengeSha256,
      assertion: proof.assertion,
      credentialIdB64u: proof.credentialIdB64u,
      assertedSignCount: proof.assertedSignCount,
    });
    let status = 'QUEUED';
    let replay = false;
    if (!outcome.inserted) {
      // the same request again (a retry with a fresh signature) answers with its stored status; another payload under the same id is a conflict
      if (outcome.existing.payloadSha256 !== hash) throw new ApiError('DUPLICATE_REQUEST');
      status = outcome.existing.status;
      replay = true;
    }
    return {
      result: { request_id: requestId, status },
      audit: {
        action: replay ? `${action}_REPLAY` : action,
        targetType: 'WIKI_REQUEST',
        targetId: requestId,
        after: auditState({ request_id: requestId, request_kind: kind }),
        reason,
      },
    };
  }

  async status(tx: AdminTx['scope'], requestId: string) {
    const found = await this.inbox.status(tx, requestId);
    if (found === undefined) throw new ApiError('NOT_FOUND');
    return { request_id: requestId, status: found.status, detail_code: found.detailCode };
  }
}
