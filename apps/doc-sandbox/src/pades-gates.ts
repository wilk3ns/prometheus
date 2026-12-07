import { byteRangeGapSound } from './pdf-inspect.js';
import { canon, closure, isRecord, refKey, type QDoc, type QObj, type Xref } from './qpdf-model.js';

/**
 * The PAdES-B-B / B-LT Track-2 gates (TC-23, replacing TC-18 4). Every gate is a PURE function over already-extracted facts and
 * returns `{ ok: true }` or `{ ok: false, outcome, reason }`; running the tools (qpdf, mutool, pdfsig) is the caller's job. Anything a
 * gate cannot prove fails closed to Track 1 (the rebuilt-from-pixels path), except active content, which is REJECTED.
 */
export type GateOutcome = 'TRACK_1' | 'REJECTED';
export type GateReason =
  | 'MULTIPLE_SIGNATURES'
  | 'SUBFILTER_NOT_ALLOWED'
  | 'BYTERANGE_GAP'
  | 'BYTERANGE_NOT_AT_EOF'
  | 'ACTIVE_CONTENT'
  | 'OBJECT_REMOVED'
  | 'DIFF_INCONSISTENT'
  | 'ROOT_CHANGED'
  | 'SIGNED_OBJECT_CHANGED'
  | 'CATALOG_CHANGED'
  | 'TRAILER_NOT_ALLOWED'
  | 'DSS_REFERENCES_SIGNED_OBJECT'
  | 'UNREACHABLE_OR_FOREIGN_ADDITION'
  | 'ADDITION_REACHABLE_FROM_DOCUMENT'
  | 'DSS_SHAPE'
  | 'RENDER_DIFFERS'
  | 'QPDF_WARNINGS'
  | 'TOOL_FAILURE'
  | 'CRYPTO_ENV_FAULT'
  | 'SIGNATURE_INVALID';
export type GateResult<T extends object = object> =
  | ({ readonly ok: true } & T)
  | { readonly ok: false; readonly outcome: GateOutcome; readonly reason: GateReason };

const fail = (
  reason: GateReason,
  outcome: GateOutcome = 'TRACK_1',
): { ok: false; outcome: GateOutcome; reason: GateReason } => ({
  ok: false,
  outcome,
  reason,
});

// ------------------------------------------------------------------------------------------------ gate i: signature shape
export interface SignatureDictFacts {
  /** `/ByteRange` as found in the dict (empty when absent: a `/Type /Sig` dict without one). */
  readonly byteRange: readonly number[];
  readonly subFilter: string | null;
}
const ALLOWED_SUBFILTERS: readonly string[] = ['/ETSI.CAdES.detached', '/adbe.pkcs7.detached'];

export type SignaturePath = 'B-B' | 'B-LT';

/** The signature dicts of a parsed document: every dict with a `/ByteRange` or `/Type /Sig` (a DocTimeStamp has a `/ByteRange`). */
export function signatureDicts(doc: QDoc): SignatureDictFacts[] {
  const out: SignatureDictFacts[] = [];
  for (const o of doc.objects.values()) {
    const v = o.value;
    if (!isRecord(v)) continue;
    const br = v['/ByteRange'];
    if (!Array.isArray(br) && v['/Type'] !== '/Sig') continue;
    const sf = v['/SubFilter'];
    out.push({
      byteRange: Array.isArray(br) && br.every((n) => typeof n === 'number') ? br : [],
      subFilter: typeof sf === 'string' ? sf : null,
    });
  }
  return out;
}

export function gateSignatureShape(
  bytes: Uint8Array,
  sigs: readonly SignatureDictFacts[],
): GateResult<{ path: SignaturePath; end1: number }> {
  if (sigs.length !== 1) return fail('MULTIPLE_SIGNATURES');
  const sig = sigs[0] as SignatureDictFacts;
  if (sig.subFilter === null || !ALLOWED_SUBFILTERS.includes(sig.subFilter))
    return fail('SUBFILTER_NOT_ALLOWED');
  if (!byteRangeGapSound(bytes, sig.byteRange)) return fail('BYTERANGE_GAP');
  const end1 = (sig.byteRange[2] ?? 0) + (sig.byteRange[3] ?? 0);
  if (!endsAtEof(bytes.subarray(0, end1))) return fail('BYTERANGE_NOT_AT_EOF');
  return { ok: true, path: end1 === bytes.length ? 'B-B' : 'B-LT', end1 };
}

/** At most one trailing EOL (`\r\n`, `\n` or `\r`) is stripped, then the prefix must end `%%EOF`. */
function endsAtEof(prefix: Uint8Array): boolean {
  let n = prefix.length;
  if (prefix[n - 1] === 0x0a) n -= prefix[n - 2] === 0x0d ? 2 : 1;
  else if (prefix[n - 1] === 0x0d) n -= 1;
  return Buffer.from(prefix.subarray(Math.max(0, n - 5), n)).toString('latin1') === '%%EOF';
}

// ------------------------------------------------------------------------------------------------ gates ii + iii: revision diff
export interface RevisionFacts {
  /** qpdf json of `full[0:end_1]` (O1) and of the full file (O2); `--show-xref` of each (X1, X2). */
  readonly o1: QDoc;
  readonly o2: QDoc;
  readonly x1: Xref;
  readonly x2: Xref;
}

const DSS_KEYS: readonly string[] = ['/Type', '/Certs', '/OCSPs', '/CRLs', '/VRI'];
const VRI_ENTRY_KEYS: readonly string[] = ['/Type', '/Cert', '/OCSP', '/CRL', '/TU', '/TS'];
const XREF_STREAM_KEYS: readonly string[] = [
  '/Type',
  '/Size',
  '/Index',
  '/Prev',
  '/W',
  '/Root',
  '/Info',
  '/ID',
  '/Length',
  '/Filter',
  '/DecodeParms',
];

const rootKey = (d: QDoc): string | null => refKey(d.trailer['/Root']);
const infoKey = (d: QDoc): string | null => refKey(d.trailer['/Info']);
const typeOf = (o: QObj): unknown => (isRecord(o.value) ? o.value['/Type'] : undefined);
const keysOf = (o: QObj | undefined): string[] =>
  o !== undefined && isRecord(o.value) ? Object.keys(o.value) : [];

/** Objects whose bytes differ between the revisions, from the xref alone (byte-identity pre-filter). */
function rewrittenObjects(f: RevisionFacts): Set<string> {
  const rewritten = new Set<string>();
  for (const k of f.o1.objects.keys()) {
    const a = f.x1.get(k);
    const b = f.x2.get(k);
    if (a?.kind === 'uncompressed' && b?.kind === 'uncompressed' && a.offset === b.offset) continue;
    if (
      a?.kind === 'compressed' &&
      b?.kind === 'compressed' &&
      a.container === b.container &&
      a.index === b.index
    )
      continue;
    rewritten.add(k);
  }
  // a compressed object is only as stable as its container
  for (const k of f.o1.objects.keys()) {
    const a = f.x1.get(k);
    if (a?.kind === 'compressed' && rewritten.has(a.container)) rewritten.add(k);
  }
  return rewritten;
}

/**
 * The ONLY rewrite of a signed object that Track 2 allows: the document /Info, as a non-stream object with identical content. The
 * three clauses (a: it is the /Info of both revisions, b: neither side is a stream, c: the content is identical) are one predicate so a
 * test can inject a weakened one (failing control of TC-23: without the stream clause an identical-dict stream rewrite passes).
 */
export type RewriteAllowed = (a: QObj, b: QObj, isInfo: boolean) => boolean;
export const infoRewriteAllowed: RewriteAllowed = (a, b, isInfo) =>
  isInfo && !a.stream && !b.stream && canon(a.value) === canon(b.value);

export function gateRevisionDiff(f: RevisionFacts, allowed: RewriteAllowed = infoRewriteAllowed): GateResult {
  const { o1, o2 } = f;
  for (const k of o1.objects.keys()) if (!o2.objects.has(k)) return fail('OBJECT_REMOVED');

  const rewritten = rewrittenObjects(f);
  for (const [k, a] of o1.objects) {
    const b = o2.objects.get(k) as QObj;
    if ((a.stream !== b.stream || canon(a.value) !== canon(b.value)) && !rewritten.has(k))
      return fail('DIFF_INCONSISTENT');
  }
  const root1 = rootKey(o1);
  const root2 = rootKey(o2);
  if (root1 === null || root1 !== root2) return fail('ROOT_CHANGED');
  const info1 = infoKey(o1);
  const info2 = infoKey(o2);
  for (const k of rewritten) {
    if (k === root1) continue;
    const a = o1.objects.get(k) as QObj;
    const b = o2.objects.get(k) as QObj;
    const isInfo = k === info1 && k === info2;
    if (!allowed(a, b, isInfo)) return fail('SIGNED_OBJECT_CHANGED');
  }

  const cat1 = o1.objects.get(root1) as QObj;
  const cat2 = o2.objects.get(root1) as QObj;
  if (!isRecord(cat1.value) || !isRecord(cat2.value)) return fail('CATALOG_CHANGED');
  const k1 = Object.keys(cat1.value);
  const k2 = Object.keys(cat2.value);
  if (k1.some((k) => !k2.includes(k)) || k2.filter((k) => !k1.includes(k)).join() !== '/DSS')
    return fail('CATALOG_CHANGED');
  for (const k of k1) if (canon(cat1.value[k]) !== canon(cat2.value[k])) return fail('CATALOG_CHANGED');

  if (o2.trailer['/Encrypt'] !== undefined || o2.trailer['/XRefStm'] !== undefined)
    return fail('TRAILER_NOT_ALLOWED');
  const added = [...o2.objects.keys()].filter((k) => !o1.objects.has(k));
  for (const k of added) {
    const o = o2.objects.get(k) as QObj;
    if (typeOf(o) === '/XRef' && keysOf(o).some((x) => !XREF_STREAM_KEYS.includes(x)))
      return fail('TRAILER_NOT_ALLOWED');
  }
  return gateDssClosure(f, root1, info2, added);
}

function gateDssClosure(
  f: RevisionFacts,
  root: string,
  info: string | null,
  addedAll: readonly string[],
): GateResult {
  const { o1, o2 } = f;
  const added = new Set(
    addedAll.filter((k) => {
      const t = typeOf(o2.objects.get(k) as QObj);
      return t !== '/XRef' && t !== '/ObjStm';
    }),
  );
  const cat = (o2.objects.get(root) as QObj).value as Record<string, unknown>;
  const dss = cat['/DSS'];
  const d = closure(o2, [dss]);
  const dssKey = refKey(dss);
  if (dssKey !== null) d.add(dssKey);
  for (const k of d) if (o1.objects.has(k)) return fail('DSS_REFERENCES_SIGNED_OBJECT');
  for (const k of added) if (!d.has(k)) return fail('UNREACHABLE_OR_FOREIGN_ADDITION');

  const { '/DSS': _dss, ...catalogWithoutDss } = cat;
  const doc = closure(o2, [catalogWithoutDss, ...(info === null ? [] : [`${info} R`])]);
  if (info !== null) doc.add(info);
  for (const k of added) if (doc.has(k)) return fail('ADDITION_REACHABLE_FROM_DOCUMENT');

  return dssShapeOk(o2, dss, added) ? { ok: true } : fail('DSS_SHAPE');
}

const resolve = (doc: QDoc, v: unknown): unknown => {
  const k = refKey(v);
  return k === null ? v : doc.objects.get(k)?.value;
};

/** `/Certs`, `/OCSPs`, `/CRLs` style value: a direct array of references to stream objects added by this revision. */
const streamRefs = (doc: QDoc, v: unknown, added: ReadonlySet<string>): boolean =>
  Array.isArray(v) &&
  v.every((r) => {
    const k = refKey(r);
    return k !== null && added.has(k) && doc.objects.get(k)?.stream === true;
  });

function dssShapeOk(doc: QDoc, dssRaw: unknown, added: ReadonlySet<string>): boolean {
  const dss = resolve(doc, dssRaw);
  if (!isRecord(dss) || Object.keys(dss).some((k) => !DSS_KEYS.includes(k))) return false;
  for (const key of ['/Certs', '/OCSPs', '/CRLs'])
    if (key in dss && !streamRefs(doc, dss[key], added)) return false;
  if (!('/VRI' in dss)) return true;
  const vri = resolve(doc, dss['/VRI']);
  if (!isRecord(vri)) return false;
  for (const [name, entryRaw] of Object.entries(vri)) {
    const entry = resolve(doc, entryRaw);
    if (!/^\/[0-9A-F]{40}$/.test(name) || !isRecord(entry)) return false;
    if (Object.keys(entry).some((k) => !VRI_ENTRY_KEYS.includes(k))) return false;
    for (const key of ['/Cert', '/OCSP', '/CRL'])
      if (key in entry && !streamRefs(doc, entry[key], added)) return false;
    if ('/TS' in entry && !streamRefs(doc, [entry['/TS']], added)) return false;
    if ('/TU' in entry && typeof entry['/TU'] !== 'string') return false;
  }
  return true;
}

// ------------------------------------------------------------------------------------------------ gate v: render equality
export const gateRender = (prefixPixmapSha256: string, fullPixmapSha256: string): GateResult =>
  prefixPixmapSha256 === fullPixmapSha256 ? { ok: true } : fail('RENDER_DIFFERS');

// ------------------------------------------------------------------------------------------------ gate vi: crypto on the prefix
export interface PdfsigRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly exitAllowed: boolean;
}

/** `pdfsig -nocert -nssdir <ro db> prefix.pdf`. Trust anchors are not evaluated; any NSS noise is an environment fault, not a verdict. */
export function gatePdfsig(r: PdfsigRun): GateResult {
  if (r.timedOut || !r.exitAllowed) return fail('CRYPTO_ENV_FAULT');
  if (/NSS_Init failed|NSS.*(error|fail)/i.test(r.stderr)) return fail('CRYPTO_ENV_FAULT');
  const blocks = r.stdout.match(/^Signature #\d+:/gm) ?? [];
  const valid = /Signature Validation:\s*Signature is Valid\./.test(r.stdout);
  if (
    blocks.length !== 1 ||
    blocks[0] !== 'Signature #1:' ||
    !valid ||
    !/Total document signed/.test(r.stdout)
  )
    return fail('SIGNATURE_INVALID');
  return { ok: true };
}

/** Gate iv: the existing active-key scan result (`inspectPdf().activeKeys`) over the FULL file, `/ObjStm` included. */
export const gateActiveContent = (activeKeys: readonly string[]): GateResult =>
  activeKeys.length === 0 ? { ok: true } : fail('ACTIVE_CONTENT', 'REJECTED');
