import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { CB06 } from '../../src/modules/econ/domain/breakers.js';
import { breakerSnapshot, flagSnapshot } from './global-state.js';
import { asMigrator } from './migrator-sql.js';

/**
 * The fixture of the two `sweep-global-evaluators*.it.ts` files (R1 cycle 2): rows that make WF-15 trip CB-06 (enough disputes past the inquiry stage, whatever book of paid orders the earlier files left) and the reads and
 * the repair of what the trip changes (the breaker and its kill switch `scale_pause`). `trippingRows()` returns the repair, to be run in `afterAll`.
 */
const WF15_JOB = 'wf15:breakers';

/** The next sweep of any replica may run WF-15: nobody holds its claim. */
export const wf15ClaimDue = (): string =>
  adminSql(`DELETE FROM ops.core_job_claim WHERE job = '${WF15_JOB}'`);

const hex = (n: number): string => randomUUID().replaceAll('-', '').repeat(3).slice(0, n);

export const cb06State = (): string =>
  adminSql(`SELECT state FROM econ.breaker_state WHERE breaker_id = 'CB-06'`);
export const scalePause = (): string =>
  adminSql(`SELECT enabled || '|' || source FROM ops.system_feature_flag WHERE flag_key = 'scale_pause'`);

/** Every breaker GREEN and `scale_pause` as the seed has it: this file's own clean start, whatever an earlier file left. */
export function cleanBreakersAndKillSwitch(): void {
  adminSql(
    `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL, cleared_by_admin_id = NULL, cleared_at = NULL`,
  );
  asMigrator(
    `UPDATE ops.system_feature_flag SET enabled = false, source = 'SEED', updated_by_admin_id = NULL, reason = NULL WHERE flag_key = 'scale_pause'`,
  );
}

/**
 * How many disputed orders trip CB-06 over the orders already in the database. Two are enough while the lifetime book is small (`CB06.redAbsolute`); from `CB06.smallBookOrders` paid orders on, which one
 * property test of an earlier file leaves, only the rate decides, so the fixture adds what puts disputes / orders above `CB06.redRatePerMille`. Every order counts here, paid or not: never too few.
 */
const trippingDisputes = (): number => {
  const orders = Number(adminSql('SELECT count(*) FROM commerce."order"'));
  return CB06.redAbsolute + Math.floor((orders * CB06.redRatePerMille) / (1000 - CB06.redRatePerMille));
};

/** The rows a fixture of this file created and still holds: applicants, orders and obligations carrying its tag. */
const leftoverRows = (tag: string): string =>
  adminSql(
    `SELECT (SELECT count(*) FROM identity.applicant WHERE personal_email = '${tag}@it.invalid')
          + (SELECT count(*) FROM commerce."order" WHERE order_ref LIKE '${tag}-%')
          + (SELECT count(*) FROM commerce.settlement_obligation WHERE dedupe_key LIKE '${tag}-dp-%')`,
  );

/**
 * Seeds the tripping rows (after a clean start) and returns the function that puts the breakers and flags back exactly as they were before AND deletes every row the fixture created
 * (the obligations, then the orders, then the applicant), so that no later file finds a dispute it did not make; it throws if any row of the tag remains.
 */
export function trippingRows(): () => void {
  const restoreBreakers = breakerSnapshot();
  const restoreFlags = flagSnapshot();
  cleanBreakersAndKillSwitch();
  const tag = `swe-${randomUUID().slice(0, 8)}`;
  const applicant = randomUUID();
  adminSql(
    `INSERT INTO identity.applicant (id, personal_email, email_canonical_hmac, identity_anchor_hmac, attribution_json)
      VALUES ('${applicant}', '${tag}@it.invalid', '${hex(64)}', '${hex(64)}', '{}')`,
  );
  const disputes = trippingDisputes();
  for (let i = 0; i < disputes; i += 1) {
    const orderId = randomUUID();
    adminSql(
      `INSERT INTO commerce."order" (id, order_ref, applicant_id, season_code, catalog_used, price_set_id, priced_inputs_json, priced_sha256, status, tax_jurisdiction,
          az_vat_regime, list_subtotal_eur_cents, gross_eur_cents, net_eur_cents, payment_window_expires_at, paid_at)
        VALUES ('${orderId}', '${tag}-${i}', '${applicant}', '2027', 'BETA_PRE_VAT', (SELECT id FROM commerce.price_set WHERE catalog = 'BETA_PRE_VAT' AND source = 'SEED'), '{}', '${hex(64)}', 'PAID',
          'AZ', 'PRE_STS_BETA', 5000, 5000, 5000, now() + interval '1 day', now())`,
    );
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, dispute_status, chargeback_activated_at)
        VALUES ('${randomUUID()}', '${tag}-dp-${orderId}', 'DISPUTE', '${orderId}', 'IT', 'needs_response', now())`,
    );
  }
  return () => {
    restoreBreakers();
    restoreFlags();
    adminSql(`DELETE FROM commerce.settlement_obligation WHERE dedupe_key LIKE '${tag}-dp-%'`);
    adminSql(`DELETE FROM commerce."order" WHERE order_ref LIKE '${tag}-%'`);
    adminSql(`DELETE FROM identity.applicant WHERE id = '${applicant}'`);
    const left = leftoverRows(tag);
    if (left !== '0') throw new Error(`the WF-15 fixture left ${left} row(s) tagged ${tag}`);
  };
}
