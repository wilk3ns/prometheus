import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CorpusError,
  IntakeItem,
  docVlmEval,
  essayReviewEval,
  intakeEval,
  parseCorpus,
  renderSpecimenPage,
} from '../src/index.js';

const provenance = (name: string): string =>
  readFileSync(new URL(`../corpora/${name}/PROVENANCE.md`, import.meta.url), 'utf8');

describe('[ENG-T8 P15] the corpora', () => {
  it('intake: 30 dialogues, 10 per language', () => {
    const { items } = intakeEval.loadCorpus();
    expect(items).toHaveLength(30);
    for (const locale of ['az', 'ru', 'en'])
      expect(
        items.filter((i) => i.locale === locale),
        locale,
      ).toHaveLength(10);
  });

  it('doc-vlm: every specimen is Utopian, says it is a specimen, and prints what is expected of it', () => {
    const { items } = docVlmEval.loadCorpus();
    expect(items.filter((i) => i.expected.health)).toHaveLength(5);
    for (const i of items) {
      expect(i.page[0], i.id).toBe('SPECIMEN - NOT A REAL DOCUMENT');
      expect(i.page.join('\n'), i.id).toContain('UTO');
      const { mrz_lines: zone, printed_name_latin: name } = i.expected.fields;
      for (const line of zone ?? []) expect([...i.page, ...(i.band ?? [])], i.id).toContain(line);
      for (const word of (name ?? '').split(' ')) expect(i.page.join('\n'), i.id).toContain(word);
      if (i.answer !== null && !i.id.startsWith('wrong-class'))
        expect(i.answer.doc_class, i.id).toBe(i.expected.doc_class);
    }
  });

  it('essay-review: 12 essays; every comment quotes the exact passage it points at', () => {
    const { items } = essayReviewEval.loadCorpus();
    expect(items).toHaveLength(12);
    for (const i of items)
      for (const c of i.answer.comments) expect(i.draft.slice(c.start, c.end), i.id).toBe(c.quote);
  });

  it('each corpus says how it was made, holds no customer data and calls its written answers SYNTHETIC', () => {
    for (const def of [intakeEval, docVlmEval, essayReviewEval]) {
      const text = provenance(def.name);
      expect(text, def.name).toContain('**Customer data:** none.');
      expect(text, def.name).toContain('`SYNTHETIC`');
      expect(new Set(def.loadCorpus().items.map((i) => i.answer_source)), def.name).toEqual(
        new Set(['SYNTHETIC']),
      );
    }
  });

  it('the hash follows the text; an unknown key, a repeated id and an empty corpus are refused', () => {
    const line = JSON.stringify(intakeEval.loadCorpus().items[0]);
    const one = parseCorpus('x', `${line}\n`, IntakeItem);
    expect(one.items).toHaveLength(1);
    expect(parseCorpus('x', `${line}\n\n`, IntakeItem).sha256).not.toBe(one.sha256);
    expect(() => parseCorpus('x', `${line}\n${line}\n`, IntakeItem)).toThrow(CorpusError);
    expect(() => parseCorpus('x', '\n', IntakeItem)).toThrow(CorpusError);
    expect(() => parseCorpus('x', line.replace('"id"', '"extra":1,"id"'), IntakeItem)).toThrow(CorpusError);
  });
});

describe('[ENG-T8 P15] the specimen page', () => {
  const a4 = (...page: string[]) => renderSpecimenPage({ canvas: 'A4', page });

  it('is a PNG as wide as its text, the same for the same text, and refuses a character it cannot draw', () => {
    const page = a4('P<UTO', 'AB');
    expect(page.subarray(1, 4).toString('latin1')).toBe('PNG');
    const width = 2 * 48 + 5 * 24;
    expect([page.readUInt32BE(16), page.readUInt32BE(20)]).toEqual([width, Math.ceil(width * 1.4142)]);
    expect(a4('P<UTO', 'AB').equals(page)).toBe(true);
    expect(a4('P<UTO', 'AC').equals(page)).toBe(false);
    expect(() => a4('é')).toThrow(RangeError);
  });

  it('[P17.0b] refuses lines that do not fit instead of cutting them; CONTROL: one line, or one character, fewer fits', () => {
    const lines = (n: number): string[] => Array.from({ length: n }, () => 'A');
    const bio = (page: string[], band: string[]) => () =>
      renderSpecimenPage({ canvas: 'BIO_PAGE', page, band });
    const card = (page: string[]) => () => renderSpecimenPage({ canvas: 'CARD', page });
    expect(bio(lines(12), lines(4))).not.toThrow();
    expect(bio(lines(13), lines(1))).toThrow(RangeError);
    expect(bio(lines(1), lines(5))).toThrow(RangeError);
    expect(bio(['A'.repeat(44)], ['A'.repeat(44)])).not.toThrow();
    expect(bio(lines(1), ['A'.repeat(45)])).toThrow(RangeError);
    expect(card(lines(9))).not.toThrow();
    expect(card(lines(10))).toThrow(RangeError);
    expect(() => a4(...lines(9))).toThrow(RangeError);
    expect(() => renderSpecimenPage({ canvas: 'A4', page: ['A'], band: ['A'] })).toThrow(RangeError);
  });
});
