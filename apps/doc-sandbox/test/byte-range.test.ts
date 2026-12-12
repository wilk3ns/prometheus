import { describe, expect, it } from 'vitest';
import { byteRangeGapSound } from '../src/pdf-inspect.js';

/**
 * [T5-M-C][gate 5][TC-14 HIGH-4] `/ByteRange` soundness as a pure function over a synthetic file: `HEAD <hex> TAIL`, where the gap is
 * exactly the `/Contents` string. Every vector other than the valid one must fail; the CONTROL (the old check, `r[2]+r[3] === size`
 * only) accepts the prefix-shift and the wide gap, which is the defect.
 */
const enc = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'latin1'));
const HEAD = '%PDF-1.7 head ';
const HEX = '<30820a1b>';
const TAIL = ' tail %%EOF';
const file = enc(HEAD + HEX + TAIL);
const b = HEAD.length;
const c = b + HEX.length;
const valid = [0, b, c, file.length - c];

const oldCheck = (bytes: Uint8Array, r: readonly number[]): boolean =>
  r.length === 4 && (r[2] ?? 0) + (r[3] ?? 0) === bytes.length;

describe('[T5-M-C][gate 5] byteRangeGapSound', () => {
  it('the valid range (0, gap = one hex string, reaches EOF) is sound', () => {
    expect(byteRangeGapSound(file, valid)).toBe(true);
  });

  it('a prefix shift (r[0] > 0: unsigned leading bytes) is refused; the OLD check accepts it (control)', () => {
    const shifted = [9, b - 9, c, file.length - c];
    expect(byteRangeGapSound(file, shifted)).toBe(false);
    expect(oldCheck(file, shifted)).toBe(true);
  });

  it('a wide gap that swallows an embedded obj and ends on ">" is refused; the OLD check accepts it (control)', () => {
    const wide = enc(`${HEAD}${HEX} 7 0 obj << /OpenAction /X >> endobj <</Z>> ${TAIL}`);
    const gapEnd = HEAD.length + HEX.length + ' 7 0 obj << /OpenAction /X >> endobj <</Z>>'.length;
    const r = [0, b, gapEnd, wide.length - gapEnd];
    expect(wide[gapEnd - 1]).toBe(0x3e);
    expect(byteRangeGapSound(wide, r)).toBe(false);
    expect(oldCheck(wide, r)).toBe(true);
  });

  it('every other malformation is refused', () => {
    expect(byteRangeGapSound(file, [0, b, c])).toBe(false); // length
    expect(byteRangeGapSound(file, [0, b, c, file.length - c + 1])).toBe(false); // runs past the end of the file
    expect(byteRangeGapSound(file, [0, b, c, file.length - c - 1])).toBe(true); // stops short: a later revision follows (B-LT, gate i decides)
    expect(byteRangeGapSound(file, [0, -1, c, file.length - c])).toBe(false); // negative
    expect(byteRangeGapSound(file, [0, 1.5, c, file.length - c])).toBe(false); // not an integer
    expect(byteRangeGapSound(file, [0, c, c, file.length - c])).toBe(false); // empty gap
    expect(byteRangeGapSound(file, [0, b + 1, c, file.length - c])).toBe(false); // gap does not start on "<"
    expect(byteRangeGapSound(file, [0, b, c - 1, file.length - c + 1])).toBe(false); // gap does not end on ">"
    expect(byteRangeGapSound(enc(`${HEAD}<30zz0a1b>${TAIL}`), valid)).toBe(false); // non-hex inside the gap
  });
});
