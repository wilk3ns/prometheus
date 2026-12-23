import { randomUUID } from 'node:crypto';
import type { CampaignLabelKey } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import { FOUNDING_BETA_ID } from './campaign-seats-it.js';

/**
 * Campaigns are global state of the one integration database (one campaign in force at any instant, and the Founding Beta seed is open-ended). A file that needs another campaign scheduled sets the
 * seed aside and puts it back; a file that leaves a back-office campaign scheduled fails the global-state guard. Everything here is admin SQL with the row guard off for the statement: fixtures, never
 * a path the product has.
 */
const unguarded = (statement: string): void => {
  adminSql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard;
      ${statement};
      ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
};

/** The seed stops occupying the calendar (ended one millisecond after it started). */
export function setSeedAside(): void {
  unguarded(
    `UPDATE commerce.price_campaign SET status = 'ENDED', ended_at = starts_at + interval '1 millisecond' WHERE id = '${FOUNDING_BETA_ID}'`,
  );
}

/** The seed as migration 0032 wrote it: SCHEDULED, open-ended, no decision, no close. */
export function restoreSeed(): void {
  unguarded(
    `UPDATE commerce.price_campaign SET status = 'SCHEDULED', ends_at = NULL, ended_at = NULL, decided_by_admin_id = NULL, decided_at = NULL, decision_challenge_sha256 = NULL,
       closed_by_admin_id = NULL, closed_at = NULL, close_challenge_sha256 = NULL WHERE id = '${FOUNDING_BETA_ID}'`,
  );
}

/** Every back-office campaign leaves the calendar and the queue (CANCELLED): the rows stay (orders may reference them), nothing is in force or pending. */
export function retireBackofficeCampaigns(): void {
  unguarded(
    `UPDATE commerce.price_campaign SET status = 'CANCELLED', ended_at = NULL WHERE source = 'BACKOFFICE' AND status IN ('PROPOSED', 'SCHEDULED', 'ENDED')`,
  );
}

/** A campaign row written past the application (the state a test needs that no route can create, such as one that already runs). Returns its id. */
export function plantCampaign(c: {
  readonly status?: 'PROPOSED' | 'SCHEDULED';
  readonly percent?: number;
  /** SQL expressions. */
  readonly startsAt: string;
  readonly endsAt?: string;
  readonly seatCap?: number | null;
  readonly catalog?: 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE';
  /** Default: the one label a proposal may carry. */
  readonly labelKey?: CampaignLabelKey;
}): string {
  const id = randomUUID();
  const proposer = adminSql(`SELECT id FROM ops.admin_user ORDER BY email LIMIT 1`).trim();
  unguarded(
    `INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, seat_cap, status, source, reason_code, proposed_by_admin_id, payload_sha256)
     VALUES ('${id}', 'IT_${id.replaceAll('-', '').slice(0, 20).toUpperCase()}', '${c.labelKey ?? 'campaign.sale'}', '${c.catalog ?? 'OPTION_C_VAT_INCLUSIVE'}', ${String(c.percent ?? 20)}, ${c.startsAt}, ${c.endsAt ?? 'NULL'},
             ${c.seatCap === null ? 'NULL' : String(c.seatCap ?? 100)}, '${c.status ?? 'SCHEDULED'}', 'BACKOFFICE', 'SEASONAL_SALE', '${proposer}', repeat('a', 64))`,
  );
  return id;
}

export const campaignStatus = (id: string): string =>
  adminSql(`SELECT status FROM commerce.price_campaign WHERE id = '${id}'`).trim();
