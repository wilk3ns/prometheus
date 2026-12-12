import { foldConfusableLetter, foldDecimalDigits } from './fold.js';
import { stripInvisible } from './text.js';

/**
 * Identifier detection reads a SHADOW copy of the text and writes into the ORIGINAL (reviewer M-C1 C2 R-1).
 *
 * The shadow is what a person reads when they look for an identifier: NFD with every combining mark (`\p{M}`), private-use character (`\p{Co}`), object / replacement
 * character (U+FFF9..U+FFFD) and filler removed, every decimal digit ASCII, every letter of the Latin, Cyrillic and Greek scripts kept (Greek look-alikes and the
 * dotless i folded to the ASCII letter they are drawn like), and EVERYTHING ELSE a separator: a Unicode space, any non-ASCII punctuation or symbol, a modifier
 * letter (U+0640 tatweel, U+02BC, U+02D0), a letter of any other script, a leftover number sign (`p{No}`, `p{Nl}`).
 * That is an allow-list, not a denylist (reviewer C2-M-2 / R-1): whatever a sender splices between the characters of an identifier is either removed or a separator
 * the patterns already accept. Each shadow character remembers the span of the original text it stands for, so a redaction replaces exactly that span: the stored text keeps its
 * az / ru diacritics and every word that is not an identifier, byte for byte.
 *
 * One pass over the text, no look-behind: linear on any input.
 */
const FILLER_POINTS: ReadonlySet<number> = new Set([0x115f, 0x1160, 0x3164, 0x2800, 0xffa0]);
const REMOVED = /[\p{M}\p{Co}\p{Cs}\uFFF9-\uFFFD]/u;
const DECIMAL = /\p{Nd}/u;
/** A letter that stays a letter: the scripts of az / ru / en text and of the look-alikes people type in their place. */
const KEPT_LETTER = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}]/u;
const KEPT_SCRIPT = /\p{Script=Latin}|\p{Script=Cyrillic}|\p{Script=Greek}/u;
/**
 * How a non-ASCII punctuation mark or symbol is read: `SPACE` as a separator (a word boundary: "word⸮5ARXXK7" still holds a whole-word FIN), `JOIN` as
 * nothing (it sits between the digits of one number: "4111⸮1111..."). Detection runs both; each catches what the other cannot.
 */
export type PunctuationReading = 'SPACE' | 'JOIN';

/** The text before shadowing: NFKC, invisible characters and controls removed, every Unicode space a plain space. */
export function readableBasis(input: string): string {
  return stripInvisible(input.normalize('NFKC')).replace(/\p{Zs}/gu, ' ');
}

export interface ShadowRange {
  readonly start: number;
  readonly end: number;
  readonly token: string;
}

export class ShadowText {
  private constructor(
    readonly original: string,
    /** The shadow string the patterns run on. */
    readonly text: string,
    private readonly from: Int32Array,
    private readonly to: Int32Array,
    private readonly tok: Uint8Array,
  ) {}

  /** The shadow of `original` (callers pass `readableBasis(...)`). A character below U+0080 is kept as it is. */
  static of(original: string, punctuation: PunctuationReading = 'SPACE'): ShadowText {
    const chars: string[] = [];
    const from: number[] = [];
    const to: number[] = [];
    let lastFrom = -1;
    let i = 0;
    for (const ch of original) {
      const next = i + ch.length;
      let contributed = false;
      if (ch.charCodeAt(0) < 0x80) {
        chars.push(ch);
        from.push(i);
        to.push(next);
        contributed = true;
      } else {
        for (const part of ch.normalize('NFD')) {
          const point = part.codePointAt(0) ?? 0;
          if (REMOVED.test(part) || FILLER_POINTS.has(point)) continue;
          const isDigit = DECIMAL.test(part);
          const isLetter = !isDigit && KEPT_LETTER.test(part) && KEPT_SCRIPT.test(part);
          const separator = !isDigit && !isLetter;
          if (separator && punctuation === 'JOIN') continue;
          const shadow = separator
            ? ' '
            : isDigit
              ? foldDecimalDigits(part)
              : (foldConfusableLetter(part) ?? part);
          for (const unit of shadow) {
            chars.push(unit);
            from.push(i);
            to.push(next);
            contributed = true;
          }
        }
      }
      if (contributed) lastFrom = i;
      else if (lastFrom >= 0) {
        // a removed character belongs to the character before it: a redaction swallows a mark spliced after the last digit
        for (let k = to.length - 1; k >= 0 && from[k] === lastFrom; k -= 1) to[k] = next;
      }
      i = next;
    }
    return new ShadowText(
      original,
      chars.join(''),
      Int32Array.from(from),
      Int32Array.from(to),
      new Uint8Array(chars.length),
    );
  }

  /** The same shadow with its text mapped one character to one character (`foldLookalikes`); a mapping that changes the length is ignored. */
  mapSameLength(fn: (text: string) => string): ShadowText {
    const mapped = fn(this.text);
    return mapped.length === this.text.length
      ? new ShadowText(this.original, mapped, this.from, this.to, this.tok)
      : this;
  }

  /** Replaces every range (sorted, non-overlapping) with its token; the span of original text behind the range is replaced with it. */
  replaceRanges(ranges: readonly ShadowRange[]): ShadowText {
    if (ranges.length === 0) return this;
    const chars: string[] = [];
    const from: number[] = [];
    const to: number[] = [];
    const tok: number[] = [];
    let cursor = 0;
    const copy = (a: number, b: number): void => {
      for (let k = a; k < b; k += 1) {
        chars.push(this.text[k] ?? '');
        from.push(this.from[k] ?? 0);
        to.push(this.to[k] ?? 0);
        tok.push(this.tok[k] ?? 0);
      }
    };
    for (const range of ranges) {
      copy(cursor, range.start);
      const f = this.from[range.start] ?? 0;
      const t = this.to[range.end - 1] ?? 0;
      for (const unit of range.token) {
        chars.push(unit);
        from.push(f);
        to.push(t);
        tok.push(1);
      }
      cursor = range.end;
    }
    copy(cursor, this.text.length);
    return new ShadowText(
      this.original,
      chars.join(''),
      Int32Array.from(from),
      Int32Array.from(to),
      Uint8Array.from(tok),
    );
  }

  /** Every match of `pattern` (global) for which `token` returns a token. A zero-length match is ignored. */
  replace(pattern: RegExp, token: (match: RegExpMatchArray) => string | undefined): ShadowText {
    const ranges: ShadowRange[] = [];
    for (const m of this.text.matchAll(pattern)) {
      if (m[0].length === 0) continue;
      const t = token(m);
      if (t !== undefined) ranges.push({ start: m.index, end: m.index + m[0].length, token: t });
    }
    return this.replaceRanges(ranges);
  }

  /** The original text with every redacted span replaced by its token. */
  render(): string {
    let out = '';
    let cursor = 0;
    for (let i = 0; i < this.text.length; i += 1) {
      const f = this.from[i] ?? 0;
      if (f < cursor) continue;
      out += this.original.slice(cursor, f);
      if (this.tok[i] === 1) {
        let j = i;
        while (j < this.text.length && this.tok[j] === 1 && this.from[j] === f) j += 1;
        out += this.text.slice(i, j);
        i = j - 1;
      } else out += this.original.slice(f, this.to[i]);
      cursor = this.to[i] ?? cursor;
    }
    return out + this.original.slice(cursor);
  }
}
