import { randomUUID } from 'node:crypto';
import { adminSql } from '@prometheus/db/testing';
import { breakerSnapshot, flagSnapshot } from './global-state.js';
import { asMigrator } from './migrator-sql.js';

/**
 * The fixture of the two `sweep-global-evaluators*.it.ts` files (R1 cycle 2): rows that make WF-15 trip CB-06 (two disputes past the inquiry stage while the lifetime book is small) and the reads and
 * the repair of what the trip changes (the breaker and its kill switch `scale_pause`). `trippingRows()` returns the repair, to be run in `afterAll`.
 */
export const WF15_CLAIM_KEY = 'wf15:breakers';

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

/** Seeds the tripping rows (after a clean start) and returns the function that puts the breakers and flags back exactly as they were before. */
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
  for (let i = 0; i < 2; i += 1) {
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
  };
}
