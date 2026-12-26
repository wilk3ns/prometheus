import { existsSync, readFileSync } from 'node:fs';
import { sha256Hex } from '@prometheus/kernel';
import type { z } from 'zod';

/** A corpus as the runner reads it: `corpora/<name>/items.jsonl`, one JSON item per line, beside the `PROVENANCE.md` that says how each was made. */
export interface Corpus<I> {
  readonly name: string;
  /** SHA-256 of the exact text of `items.jsonl` (LF line endings): the report names what was scored. */
  readonly sha256: string;
  readonly items: readonly I[];
}

/** What every item has, whatever its eval. */
export interface CorpusItem {
  readonly id: string;
  /** Who wrote the committed answer: a person (`SYNTHETIC`) or a model whose real answer was recorded (`RECORDED`). */
  readonly answer_source: AnswerSource;
}

export type AnswerSource = 'RECORDED' | 'SYNTHETIC';

export class CorpusError extends Error {
  override readonly name = 'CorpusError';
}

/** `src/` and `dist/` sit at the same depth, so this resolves for the sources and for the build. */
const fileOf = (corpus: string, file: string): URL =>
  new URL(`../corpora/${corpus}/${file}`, import.meta.url);

const readLf = (corpus: string, file: string): string =>
  readFileSync(fileOf(corpus, file), 'utf8').replace(/\r\n/g, '\n');

/** A binary file of a corpus, `undefined` when there is none. */
export function readCorpusFile(corpus: string, file: string): Buffer | undefined {
  const url = fileOf(corpus, file);
  return existsSync(url) ? readFileSync(url) : undefined;
}

export function parseCorpus<I extends CorpusItem>(name: string, text: string, item: z.ZodType<I>): Corpus<I> {
  const items = text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, index) => {
      const parsed = item.safeParse(JSON.parse(line));
      if (!parsed.success)
        throw new CorpusError(`${name}, line ${index + 1}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
      return parsed.data;
    });
  if (items.length === 0) throw new CorpusError(`${name} is empty`);
  if (new Set(items.map((i) => i.id)).size !== items.length) throw new CorpusError(`${name} repeats an id`);
  return { name, sha256: sha256Hex(text), items };
}

export function loadCorpus<I extends CorpusItem>(name: string, item: z.ZodType<I>): Corpus<I> {
  if (readLf(name, 'PROVENANCE.md').trim() === '') throw new CorpusError(`${name} has no provenance`);
  return parseCorpus(name, readLf(name, 'items.jsonl'), item);
}
