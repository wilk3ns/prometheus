import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';

type Trx = Transaction<DB>;

/** The dedupe signals of one applicant (`commerce.fraud_identity_signal`; every value is a keyed HMAC, never a raw identifier). */
export interface Signals {
  readonly email: string | null;
  readonly phone: string | null;
  readonly card: string | null;
  readonly mrz: string | null;
}

export async function signalsIn(trx: Trx, applicantId: string | null): Promise<Signals> {
  if (applicantId === null) return { email: null, phone: null, card: null, mrz: null };
  const s = await trx
    .selectFrom('commerce.fraud_identity_signal')
    .selectAll()
    .where('applicant_id', '=', applicantId)
    .executeTakeFirst();
  if (s !== undefined) {
    return {
      email: s.email_canonical_hmac,
      phone: s.phone_hmac,
      card: s.card_fingerprint_hmac,
      mrz: s.icao_mrz_hmac,
    };
  }
  const a = await trx
    .selectFrom('identity.applicant')
    .select('email_canonical_hmac')
    .where('id', '=', applicantId)
    .executeTakeFirst();
  return { email: a?.email_canonical_hmac ?? null, phone: null, card: null, mrz: null };
}

const eq = (x: string | null, y: string | null): boolean => x !== null && y !== null && x === y;

/** Two applicants collide when ANY non-null dedupe signal is equal (NULL never collides). */
export function collides(a: Signals, b: Signals): boolean {
  return eq(a.email, b.email) || eq(a.phone, b.phone) || eq(a.card, b.card) || eq(a.mrz, b.mrz);
}

/** Collision on an identity signal other than the card (email, phone): the referral never was a distinct person. */
export function identityCollides(a: Signals, b: Signals): boolean {
  return eq(a.email, b.email) || eq(a.phone, b.phone);
}

export const sharesCard = (a: Signals, b: Signals): boolean => eq(a.card, b.card);
