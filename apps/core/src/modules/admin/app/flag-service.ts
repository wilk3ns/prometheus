import { ApiError, FLAG_ACTION_BY_KEY, type STEP_UP_ACTIONS, isDedicatedFlag } from '@prometheus/contracts';
import type { z } from 'zod';
import { auditState } from '../domain/audit.js';
import type { ActionOutcome } from './action-runner.js';
import type { FeatureFlagPort } from './ops-ports.js';
import type { AdminPrincipal, AdminTx } from './ports.js';

type FlagSetPayload = z.output<(typeof STEP_UP_ACTIONS)['FLAG_SET']['payload']>;
type CrawlerPausePayload = z.output<(typeof STEP_UP_ACTIONS)['CRAWLER_PAUSE_SET']['payload']>;

/**
 * `PATCH /api/v1/admin/flags/:flagKey` (ENG-T6 section 6 M2; architect RBAC-CONFIGURABLE section 4 and the CRAWLER-PAUSED-KEY ruling). The route's step-up action is
 * chosen by the path (`crawler.paused` is `CRAWLER_PAUSE_SET`, every other flag `FLAG_SET`), so the signature is for the flag the path names. The handler writes
 * EXACTLY the flag of the signed payload (reviewer C2-L-1): the payload's key must equal the path (the runner checks the target binding) and the write names it.
 */
export class FlagService {
  constructor(private readonly flags: FeatureFlagPort) {}

  async apply(
    tx: AdminTx,
    principal: AdminPrincipal,
    p: FlagSetPayload | CrawlerPausePayload,
    flagKeyParam: string,
  ): Promise<ActionOutcome<{ flag_key: string; enabled: boolean; changed: boolean }>> {
    // belt and braces over the runner's target binding and the catalogue schemas: the dedicated flag is only ever written under its own action
    if (p.flag_key !== flagKeyParam)
      throw new ApiError('VALIDATION_FAILED', 'payload.flag_key must equal the path');
    if (isDedicatedFlag(p.flag_key) && FLAG_ACTION_BY_KEY[p.flag_key] !== 'CRAWLER_PAUSE_SET')
      throw new ApiError('VALIDATION_FAILED');
    const out = await this.flags.set(tx.scope, {
      flagKey: p.flag_key,
      enabled: p.enabled,
      adminId: principal.adminId,
      reason: p.reason,
    });
    if (out === undefined) throw new ApiError('NOT_FOUND');
    return {
      result: { flag_key: p.flag_key, enabled: out.after, changed: out.before !== out.after },
      audit: {
        action: isDedicatedFlag(p.flag_key) ? FLAG_ACTION_BY_KEY[p.flag_key] : 'FLAG_SET',
        targetType: 'FEATURE_FLAG',
        targetId: `FLAG:${p.flag_key}`,
        before: auditState({ flag_enabled: out.before }),
        after: auditState({ flag_enabled: out.after }),
        reason: p.reason,
      },
    };
  }
}
