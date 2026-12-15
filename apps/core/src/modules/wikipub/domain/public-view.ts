import { z } from 'zod';

/**
 * The pure rules of the PUBLIC Wiki read model (ENG-T7 M-0 item 3; ADR-S-T7-03 programmatic SEO). The public sees a node only when it is ACTIVE (a spec) and not QUARANTINED, and sees a citation as
 * its official `source_url` and when it was retrieved: never the verbatim quote, the snapshot id, a lock, a score or a slot-completeness map.
 */
export const PUBLIC_CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=600';

/** The three fields of a stored citation the public may see; every other key of the stored object (quote, snapshot id) is dropped by the parse, and a missing one makes the citation unusable. */
const StoredCitation = z.object({
  field_path: z.string().min(1),
  source_url: z.url({ protocol: /^https$/ }),
  retrieved_at: z.iso.datetime({ offset: true }),
});

export interface PublicCitation {
  readonly field_path: string;
  readonly source_url: string;
  readonly retrieved_at: string;
}

/** `citations_json` as stored -> the public citations: well-formed, `https` only, deduplicated by (field, url), in field order. */
export function publicCitations(stored: unknown): PublicCitation[] {
  if (!Array.isArray(stored)) return [];
  const seen = new Set<string>();
  const out: PublicCitation[] = [];
  for (const raw of stored) {
    const parsed = StoredCitation.safeParse(raw);
    if (!parsed.success) continue;
    const key = `${parsed.data.field_path}\u0000${parsed.data.source_url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      field_path: parsed.data.field_path,
      source_url: parsed.data.source_url,
      retrieved_at: parsed.data.retrieved_at,
    });
  }
  return out.sort((a, b) => (a.field_path < b.field_path ? -1 : a.field_path > b.field_path ? 1 : 0));
}

/**
 * The display names of a university as the public may see them: ONLY the three site languages, each a short string. The stored object is free-form JSON, so it is read through an allow-list (a key that is
 * not az / ru / en, or a value that is not a short string, never leaves).
 */
export function publicDisplayNames(stored: unknown): { az?: string; ru?: string; en?: string } {
  const out: { az?: string; ru?: string; en?: string } = {};
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return out;
  const record = stored as Record<string, unknown>;
  for (const locale of ['az', 'ru', 'en'] as const) {
    const v = record[locale];
    if (typeof v === 'string' && v.trim() !== '' && v.length <= 200) out[locale] = v;
  }
  return out;
}

/** Letters Unicode does not decompose into a base letter and a mark; each folds to the ASCII a reader would type. */
const FOLD: Readonly<Record<string, string>> = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ı: 'i',
  ə: 'e',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
};

/** A URL slug of a name: lower-case ASCII words joined by hyphens (diacritics folded), at most 80 characters, never empty. */
export function slugOf(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[łøđıəßæœ]/g, (c) => FOLD[c] ?? c)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug === '' ? 'university' : slug;
}

export interface SlugSource {
  readonly id: string;
  readonly name: string;
}

/**
 * The slug of each entry of one catalogue: `slugOf(name)`, and `slugOf(name)-{id}` for every entry whose plain slug another entry shares, so a slug names ONE node. The catalogue is the
 * servable set (a node that is not public never takes a slug from one that is).
 */
export function assignSlugs(entries: readonly SlugSource[]): ReadonlyMap<string, string> {
  const plain = new Map(entries.map((e) => [e.id, slugOf(e.name)]));
  const counts = new Map<string, number>();
  for (const s of plain.values()) counts.set(s, (counts.get(s) ?? 0) + 1);
  return new Map(
    entries.map((e) => {
      const base = plain.get(e.id) ?? slugOf(e.name);
      return [e.id, (counts.get(base) ?? 0) > 1 ? `${base}-${slugOf(e.id)}` : base] as const;
    }),
  );
}

/** The node a `:slugOrKey` names: an exact key (case-insensitive) first, else a slug. */
export function resolveSlugOrKey(slugOrKey: string, slugs: ReadonlyMap<string, string>): string | undefined {
  const lower = slugOrKey.toLowerCase();
  for (const id of slugs.keys()) if (id.toLowerCase() === lower) return id;
  for (const [id, slug] of slugs) if (slug === lower) return id;
  return undefined;
}
