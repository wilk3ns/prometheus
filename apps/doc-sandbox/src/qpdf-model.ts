/**
 * A narrow, typed view of `qpdf --json=2 --json-stream-data=none` and `qpdf --show-xref` output (TC-23 3). Parsing only: no policy.
 * Object keys are `"N G"`; references inside values are qpdf's `"N G R"` strings (PDF strings carry a `u:`/`b:` prefix, names a `/`).
 */
export interface QObj {
  /** A stream object: only its dictionary is visible (`--json-stream-data=none` hides the bytes). */
  readonly stream: boolean;
  /** The dictionary (stream: the stream dict), array or scalar. */
  readonly value: unknown;
}

export interface QDoc {
  readonly objects: ReadonlyMap<string, QObj>;
  readonly trailer: Readonly<Record<string, unknown>>;
}

export type XrefEntry =
  | { readonly kind: 'uncompressed'; readonly offset: number }
  | { readonly kind: 'compressed'; readonly container: string; readonly index: number };

export type Xref = ReadonlyMap<string, XrefEntry>;

const REF = /^(\d+) (\d+) R$/;
const OBJ_KEY = /^obj:(\d+) (\d+) R$/;

export const refKey = (s: unknown): string | null => {
  if (typeof s !== 'string') return null;
  const m = REF.exec(s);
  return m === null ? null : `${m[1]} ${m[2]}`;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseQpdfJson(json: unknown): QDoc {
  const body = isRecord(json) && Array.isArray(json['qpdf']) ? (json['qpdf'] as unknown[])[1] : undefined;
  if (!isRecord(body)) throw new Error('qpdf json: unexpected shape');
  const objects = new Map<string, QObj>();
  let trailer: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === 'trailer') {
      if (isRecord(v) && isRecord(v['value'])) trailer = v['value'];
      continue;
    }
    const m = OBJ_KEY.exec(k);
    if (m === null || !isRecord(v)) continue;
    if (isRecord(v['stream']))
      objects.set(`${m[1]} ${m[2]}`, {
        stream: true,
        value: v['stream']['dict'],
      });
    else if ('value' in v) objects.set(`${m[1]} ${m[2]}`, { stream: false, value: v['value'] });
  }
  return { objects, trailer };
}

/** `qpdf --show-xref`: `N/G: uncompressed; offset = O` and `N/G: compressed; stream = S, index = I` (format pinned by the S-T6-PADES probe). */
export function parseShowXref(text: string): Xref {
  const out = new Map<string, XrefEntry>();
  for (const line of text.split('\n')) {
    const u = /^(\d+)\/(\d+): uncompressed; offset = (\d+)$/.exec(line.trim());
    if (u !== null) {
      out.set(`${u[1]} ${u[2]}`, { kind: 'uncompressed', offset: Number(u[3]) });
      continue;
    }
    const c = /^(\d+)\/(\d+): compressed; stream = (\d+), index = (\d+)$/.exec(line.trim());
    if (c !== null)
      out.set(`${c[1]} ${c[2]}`, { kind: 'compressed', container: `${c[3]} 0`, index: Number(c[4]) });
  }
  return out;
}

/** Canonical JSON: dict keys sorted, nothing else normalised (a mismatch fails closed). */
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Every object key referenced anywhere inside `v`. */
export function refsIn(v: unknown, into: Set<string> = new Set()): Set<string> {
  const k = refKey(v);
  if (k !== null) into.add(k);
  else if (Array.isArray(v)) for (const n of v) refsIn(n, into);
  else if (isRecord(v)) for (const n of Object.values(v)) refsIn(n, into);
  return into;
}

/** Reference closure over `doc` starting from the references inside `roots`. Follows stream dictionaries too. */
export function closure(doc: QDoc, roots: readonly unknown[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...roots.flatMap((r) => [...refsIn(r)])];
  while (stack.length > 0) {
    const k = stack.pop() as string;
    if (seen.has(k)) continue;
    seen.add(k);
    const o = doc.objects.get(k);
    if (o !== undefined) for (const r of refsIn(o.value)) stack.push(r);
  }
  return seen;
}

export { isRecord };
