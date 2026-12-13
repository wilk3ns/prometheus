import { COPY_U1 } from './generated/copy-u1.generated.js';

/**
 * Browser-safe COPY-U1 entry (`@prometheus/copy/strings`). It imports nothing but the generated catalog: no kernel, no `node:*`
 * built-in, so a web bundle can address verbatim regulated strings by key. Integrity (the SHA-256 drift guard) lives in the
 * server entry (`@prometheus/copy`), which records the hash of what each consent shown; the browser entry renders, it never records.
 */

export const LOCALES = ['az', 'ru', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

export type CopyKey = keyof typeof COPY_U1.entries;

export const COPY_SOURCE = COPY_U1.source;

export class CopyRenderError extends Error {
  override readonly name = 'CopyRenderError';
}

export interface CopyEntry {
  readonly text: Readonly<Record<Locale, string>>;
  readonly sha256: Readonly<Record<Locale, string>>;
}

export const ENTRIES: Readonly<Record<string, CopyEntry>> = COPY_U1.entries;

export function isCopyKey(key: string): key is CopyKey {
  return Object.hasOwn(ENTRIES, key);
}

export function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

/** The exact verbatim string (placeholders unrendered), without the server-side hash check. */
export function copyString(locale: Locale, key: CopyKey): string {
  const e = ENTRIES[key];
  if (e === undefined) throw new CopyRenderError(`unknown copy key ${key}`);
  return e.text[locale];
}

const PLACEHOLDER = /\{([a-z_]+)\}/g;

/** Placeholder names (`{name}`) used by a string. */
export function placeholders(text: string): string[] {
  return [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1] ?? ''))].sort();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RenderOptions {
  /** `html`: variable VALUES are HTML-escaped (the verbatim template keeps its own markup). */
  readonly escape: 'html' | 'none';
}

/** Fills `{var}` placeholders; the variable set must equal the string's placeholders exactly. */
export function fillPlaceholders(
  text: string,
  key: string,
  vars: Readonly<Record<string, string | number>>,
  options: RenderOptions,
): string {
  const needed = placeholders(text);
  const given = Object.keys(vars).sort();
  if (needed.join(',') !== given.join(',')) {
    throw new CopyRenderError(`${key}: needs {${needed.join(',')}}, got {${given.join(',')}}`);
  }
  return text.replace(PLACEHOLDER, (_m, name: string) => {
    const value = String(vars[name]);
    return options.escape === 'html' ? escapeHtml(value) : value;
  });
}

/** Browser-side render of a verbatim string (no hash check). */
export function renderCopyString(
  locale: Locale,
  key: CopyKey,
  vars: Readonly<Record<string, string | number>>,
  options: RenderOptions,
): string {
  return fillPlaceholders(copyString(locale, key), key, vars, options);
}
