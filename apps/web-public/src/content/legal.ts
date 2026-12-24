import type { UiLocale } from '@prometheus/ui-tokens/locale';
import { LEGAL_PAGES } from './legal-pages.generated.js';

/**
 * The public legal texts, verbatim from vault `legal/03-public-legal-pages-trilingual.md` (LEG-03-PUBLIC, FINAL v1.0) in az/ru/en, as
 * imported by `scripts/import-legal.mjs`. This module only splits a text into its blocks; `inline.tsx` renders the Markdown inside a line.
 *
 * Never linked: the EU ODR platform (Reg. (EU) 2024/3228 shut it down on 20 July 2025).
 */
export type LegalDocument = keyof typeof LEGAL_PAGES.documents;

export interface ImprintLine {
  readonly field: string;
  readonly term: string;
  readonly value: string;
}

/** The imprint of this build, one line per legal/03 §4 field. Registration fields carry the localized local text (IMPRINT_PENDING). */
export const imprintLines = (locale: UiLocale): readonly ImprintLine[] => LEGAL_PAGES.imprint[locale];

/**
 * The imprint fields that need the company's registration (InfoTS § 4). Their real values are operator configuration (`IMPRINT_*`, checked
 * by the release preflight), and the edge does not pass them to the prerendered page yet, so every build shows legal/03's local text.
 * While this list is not empty the page is `noindex` and carries `data-legal-pending`, which the release gate refuses.
 */
export const IMPRINT_PENDING = ['registry_code', 'registered_address', 'vat_number'] as const;

/** Legal documents without an approved text: none since legal/03 v1.0. The release gate and the sitemap read this list. */
export const LEGAL_DOCUMENTS_PENDING: readonly LegalDocument[] = [];

export interface LegalItem {
  /** The first line of the item and its indented continuation lines, one paragraph each. */
  readonly lines: readonly string[];
  /** An ordered list nested in the item. */
  readonly steps: readonly string[];
}
export type LegalBlock =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'paragraph'; readonly text: string }
  | { readonly kind: 'bullets'; readonly items: readonly LegalItem[] }
  | { readonly kind: 'numbers'; readonly items: readonly LegalItem[] };

interface OpenItem {
  readonly lines: string[];
  readonly steps: string[];
}

/**
 * Splits a legal/03 text into blocks. Its Markdown is a small fixed subset: `#### ` headings, `- ` and `1. ` lists, items continued or
 * numbered on a two-space indent; every other line is a paragraph of its own (clauses "1.1." are written one per line).
 */
export function legalBlocks(text: string): readonly LegalBlock[] {
  const blocks: LegalBlock[] = [];
  let list: { readonly kind: 'bullets' | 'numbers'; readonly items: OpenItem[] } | null = null;
  const addItem = (kind: 'bullets' | 'numbers', line: string): void => {
    if (list?.kind !== kind) {
      list = { kind, items: [] };
      blocks.push(list);
    }
    list.items.push({ lines: [line], steps: [] });
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (line === '') {
      list = null;
      continue;
    }
    const open: OpenItem | undefined = (list as { items: OpenItem[] } | null)?.items.at(-1);
    if (line.startsWith('  ') && open !== undefined) {
      const step = /^\d+\. (.+)$/.exec(line.trim())?.[1];
      if (step !== undefined) open.steps.push(step);
      else open.lines.push(line.trim());
      continue;
    }
    if (line.startsWith('- ')) {
      addItem('bullets', line.slice(2));
      continue;
    }
    const numbered = /^\d+\. (.+)$/.exec(line)?.[1];
    if (numbered !== undefined) {
      addItem('numbers', numbered);
      continue;
    }
    list = null;
    blocks.push(
      line.startsWith('#### ')
        ? { kind: 'heading', text: line.slice(5) }
        : { kind: 'paragraph', text: line.trim() },
    );
  }
  return blocks;
}

export const legalPage = (
  document: LegalDocument,
  locale: UiLocale,
): { readonly title: string; readonly blocks: readonly LegalBlock[] } => {
  const { title, text } = LEGAL_PAGES.documents[document][locale];
  return { title, blocks: legalBlocks(text) };
};
