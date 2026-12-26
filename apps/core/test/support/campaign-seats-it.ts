import { adminSql } from '@prometheus/db/testing';

/**
 * The Founding Beta seat cap as an IT fixture. Seats are a shared, consumable resource of the one integration database: paid and open campaign orders of EVERY
 * earlier file count against the 50, so a test whose baseline needs "a free seat" must make its own room and put the cap back as it found it, never rely on file order.
 * The cap is moved through admin SQL (the guard trigger off for the statement), as `t7-mr-campaign-seats.it.ts` does; nothing in seed or product code changes.
 */
export const FOUNDING_BETA_ID = '5eed0000-0000-4000-8000-00000000be7a';

export function readSeatCap(): number {
  return Number(
    adminSql(`SELECT seat_cap FROM commerce.price_campaign WHERE id = '${FOUNDING_BETA_ID}'`).trim(),
  );
}

export function setSeatCap(cap: number): void {
  adminSql(`ALTER TABLE commerce.price_campaign DISABLE TRIGGER trg_price_campaign_guard;
      UPDATE commerce.price_campaign SET seat_cap = ${String(cap)} WHERE id = '${FOUNDING_BETA_ID}';
      ALTER TABLE commerce.price_campaign ENABLE TRIGGER trg_price_campaign_guard`);
}

export function seatsTakenNow(): number {
  return Number(adminSql(`SELECT commerce.campaign_seats_taken('${FOUNDING_BETA_ID}'::uuid)`).trim());
}

/**
 * Makes room for `headroom` more campaign orders on top of every seat taken so far and returns the function that puts the cap back to what it was
 * (the value found, which a file that ran earlier may have left changed: it is restored, not reset to 50).
 */
export function openSeatHeadroom(headroom: number): () => void {
  const found = readSeatCap();
  setSeatCap(seatsTakenNow() + headroom);
  return () => setSeatCap(found);
}
