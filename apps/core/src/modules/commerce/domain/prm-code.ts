/**
 * `PRM-XXXXXXXX` (ENG-T5 section 3.3, L3, L4): the peer-referral code of an applicant. 8 characters from the 32-letter
 * unambiguous alphabet (no 0, 1, I, O), drawn from a CSPRNG with `byte & 31` (32 divides 256: zero modulo bias).
 * Contains no PII; its collision handling lives with the writer (INSERT ... ON CONFLICT DO NOTHING RETURNING).
 */
export const PRM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const PRM_BODY_LENGTH = 8;
export const PRM_MINT_ATTEMPTS = 5;

/** `bytes` must hold at least {@link PRM_BODY_LENGTH} CSPRNG bytes (`crypto.randomBytes(8)`). */
export function peerCodeFromBytes(bytes: Uint8Array): string {
  if (bytes.length < PRM_BODY_LENGTH) throw new RangeError('peerCodeFromBytes needs 8 random bytes');
  let body = '';
  for (let i = 0; i < PRM_BODY_LENGTH; i += 1) body += PRM_ALPHABET[(bytes[i] ?? 0) & 31];
  return `PRM-${body}`;
}
