import type { Database } from '@prometheus/db';
import {
  ALERT_CLAIM_MS,
  KyselyAlertThrottle,
  KyselyTicketAlertStore,
  TicketAlertDispatcher,
} from '../modules/ops/index.js';
import type { CoreAdapters } from './adapters.js';
import { readOpsAlertChatId } from './ops-secrets.js';

/**
 * The ops module's runtime composition (T6 architect F5): the 60 s sweep that pages the ops chat about new P0 / P1 tickets through the
 * SEPARATE send-only ops alert bot. The ops chat id is read and validated here, once, so a bad one fails the boot.
 */
export async function wireOps(deps: {
  readonly db: Database;
  readonly adapters: Pick<CoreAdapters, 'secrets' | 'opsAlertBot' | 'rateLimit'>;
  readonly log: (event: Record<string, unknown>) => void;
}): Promise<{ readonly opsAlerts: Pick<TicketAlertDispatcher, 'run'> }> {
  const { opsAlertBot, rateLimit } = deps.adapters;
  // the Telegram capability is off: nobody is paged through it, and the sweep has nothing to run (a ticket stays in the admin inbox, which is its record)
  if (opsAlertBot === undefined) return { opsAlerts: { run: () => Promise.resolve({ sent: 0, failed: 0 }) } };
  const chatId = await readOpsAlertChatId(deps.adapters.secrets);
  return {
    opsAlerts: new TicketAlertDispatcher({
      store: new KyselyTicketAlertStore(deps.db),
      sink: { send: async (text) => void (await opsAlertBot.sendMessage(chatId, text)) },
      claim: (ticketId) => rateLimit.startCooldown(`ops:alert:${ticketId}`, ALERT_CLAIM_MS),
      release: (ticketId) => rateLimit.endCooldown(`ops:alert:${ticketId}`),
      log: deps.log,
      throttle: new KyselyAlertThrottle(deps.db),
    }),
  };
}
