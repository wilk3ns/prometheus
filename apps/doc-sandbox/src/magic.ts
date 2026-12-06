/** Strict byte-offset-0 magic of the three accepted types: a `%PDF` anywhere later (a polyglot) is not a PDF. */
export type Kind = 'application/pdf' | 'image/jpeg' | 'image/png';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniff(head: Uint8Array): Kind | undefined {
  const b = Buffer.from(head.subarray(0, 8));
  if (b.subarray(0, 7).toString('latin1') === '%PDF-1.') return 'application/pdf';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.equals(PNG)) return 'image/png';
  return undefined;
}
