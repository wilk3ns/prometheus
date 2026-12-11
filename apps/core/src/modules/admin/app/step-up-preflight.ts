import { ApiError, FLAG_ACTION_BY_KEY, isDedicatedFlag, isStepUpAction } from '@prometheus/contracts';
import type { RolePermissionService } from './role-permission-service.js';
import type { WikiRequestService } from './wiki-request-service.js';

/**
 * What `/step-up/options` checks AFTER the payload parsed and BEFORE a challenge is stored (architect RBAC-CONFIGURABLE section 4): a signature is never issued for
 * something the action would refuse. The flag actions must match the flag (`crawler.paused` is `CRAWLER_PAUSE_SET`, everything else `FLAG_SET`), and the
 * permission-table actions are checked against the committed table (404 / 409 / 422), and the crawler controls against the COMM-ARCH-T6-OPTION-B policy (host, seeds, target), so
 * a refused edit stores nothing and consumes nothing.
 */
export class StepUpPreflight {
  constructor(
    private readonly roles: RolePermissionService,
    private readonly wiki: WikiRequestService,
  ) {}

  async check(action: string, payload: unknown): Promise<void> {
    if (action === 'FLAG_SET' || action === 'CRAWLER_PAUSE_SET') {
      const key = (payload as { readonly flag_key: string }).flag_key;
      const expected = isDedicatedFlag(key) ? FLAG_ACTION_BY_KEY[key] : 'FLAG_SET';
      if (expected !== action)
        throw new ApiError('VALIDATION_FAILED', 'this flag is set by another action', { status: 422 });
      return;
    }
    if (isStepUpAction(action)) await this.wiki.check(action, payload);
    await this.roles.preflight(action, payload);
  }
}
