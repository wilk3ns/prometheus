import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  gateActiveContent,
  gatePdfsig,
  gateRender,
  gateRevisionDiff,
  infoRewriteAllowed,
  type RewriteAllowed,
  gateSignatureShape,
  type GateResult,
  type RevisionFacts,
  type SignatureDictFacts,
} from '../src/pades-gates.js';
import {
  parseQpdfJson,
  parseShowXref,
  type QDoc,
  type QObj,
  type Xref,
  type XrefEntry,
} from '../src/qpdf-model.js';
import { mutateF2, PADES_DIR } from './support/pades-append.js';

/**
 * [T6-M-0][F-10][TC-23] The gates as pure functions, with a reason code asserted per failure. Gate i runs over the REAL committed
 * fixture bytes (the signature facts are read with a regex here; the probe feeds it from qpdf). Gates ii/iii run over small hand-made
 * qpdf-shaped documents here; the F1..F13 fixtures through real qpdf are exercised by the S-T6-PADES probe (phase 2).
 */
const fx = (n: string): Buffer => readFileSync(join(PADES_DIR, `${n}.pdf`));
const reason = (r: GateResult): string => (r.ok ? 'OK' : r.reason);

function sigFactsOf(bytes: Buffer): SignatureDictFacts[] {
  const text = bytes.toString('latin1');
  return [...text.matchAll(/\/ByteRange\s*\[([\d\s]+)\]/g)].map((m) => {
    const after = text.slice(Math.max(0, (m.index ?? 0) - 400), (m.index ?? 0) + 400);
    const sf = /\/SubFilter\s*(\/[\w.]+)/.exec(after);
    return { byteRange: (m[1] as string).trim().split(/\s+/).map(Number), subFilter: sf?.[1] ?? null };
  });
}

describe('[T6-M-0][F-10][gate i] signature shape over the committed fixtures', () => {
  const run = (n: string): GateResult => gateSignatureShape(fx(n), sigFactsOf(fx(n)));
  it('F1 is B-B (range reaches EOF), F2 is B-LT (a later revision follows)', () => {
    expect(run('F1')).toMatchObject({ ok: true, path: 'B-B' });
    expect(run('F2')).toMatchObject({ ok: true, path: 'B-LT' });
  });
  it.each([
    ['F3', 'MULTIPLE_SIGNATURES'],
    ['F7', 'MULTIPLE_SIGNATURES'],
    ['F10', 'BYTERANGE_GAP'],
    ['F11', 'BYTERANGE_NOT_AT_EOF'],
  ])('%s is refused with %s', (n, code) => {
    expect(reason(run(n))).toBe(code);
  });
  it('the other hand fixtures pass gate i (their defect is in a later gate)', () => {
    for (const n of ['F4', 'F5', 'F6', 'F8', 'F9', 'F12', 'F13'])
      expect(run(n), n).toMatchObject({ ok: true, path: 'B-LT' });
  });
  it('a disallowed /SubFilter (ETSI.RFC3161) is refused', () => {
    const sig = sigFactsOf(fx('F2'))[0] as SignatureDictFacts;
    expect(reason(gateSignatureShape(fx('F2'), [{ ...sig, subFilter: '/ETSI.RFC3161' }]))).toBe(
      'SUBFILTER_NOT_ALLOWED',
    );
    expect(reason(gateSignatureShape(fx('F2'), [{ ...sig, subFilter: null }]))).toBe('SUBFILTER_NOT_ALLOWED');
  });
  it('a trailing CRLF / CR after %%EOF is tolerated, a second EOL is not', () => {
    const base = Buffer.from('%PDF-1.7\nxx <ab> yy\n%%EOF');
    const mk = (tail: string): { bytes: Buffer; sig: SignatureDictFacts[] } => {
      const bytes = Buffer.concat([base, Buffer.from(tail, 'latin1')]);
      const b = base.indexOf('<');
      const c = base.indexOf('>') + 1;
      return { bytes, sig: [{ byteRange: [0, b, c, bytes.length - c], subFilter: '/ETSI.CAdES.detached' }] };
    };
    for (const tail of ['\n', '\r\n', '\r', ''])
      expect(gateSignatureShape(mk(tail).bytes, mk(tail).sig).ok, JSON.stringify(tail)).toBe(true);
    expect(reason(gateSignatureShape(mk('\n\n').bytes, mk('\n\n').sig))).toBe('BYTERANGE_NOT_AT_EOF');
  });
});

describe('[T6-M-0][F-10][TC-23] synthetic controls from F2 (deterministic bytes)', () => {
  it('pin the sha256 of F2-M0 / M1 / M2 and keep them gate-i clean (they only extend F2 after its signature)', () => {
    const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
    expect(sha(mutateF2('M0'))).toBe('d99ce6b8d8540ba294b5b40f8826e449ab77bf6e24af6025faad588d1d1b1b85');
    expect(sha(mutateF2('M1'))).toBe('5e23cb61d4fbfc5f1fb99091f4126e9896971ecd80334486f1ca965177dfb2a9');
    expect(sha(mutateF2('M2'))).toBe('e8b8a667ca2ed2a65274ae95cad99fa97bca0564690ae8ef877ec48ec6f49da9');
    for (const m of ['M0', 'M1', 'M2'] as const) {
      const b = mutateF2(m);
      expect(gateSignatureShape(b, sigFactsOf(b)), m).toMatchObject({ ok: true, path: 'B-LT' });
    }
  });
});

// ---------------------------------------------------------------------------------------------------- gates ii + iii
type Spec = { readonly value: unknown; readonly stream?: boolean; readonly at?: number | string };
type Body = Record<string, Spec>;

/** An F2-shaped pair of revisions: pages + font + content stream + catalog + info; rev 2 = DSS. `edit` mutates the rev-2 side. */
function f2Facts(
  edit: (rev2: Body) => void = () => undefined,
  trailer2: Record<string, unknown> = {},
): RevisionFacts {
  const rev1: Body = {
    '1 0': {
      value: { '/Type': '/Catalog', '/Pages': '2 0 R', '/Extensions': { '/ESIC': { '/ExtensionLevel': 1 } } },
      at: 100,
    },
    '2 0': { value: { '/Type': '/Pages', '/Kids': ['3 0 R'] }, at: 200 },
    '3 0': {
      value: { '/Type': '/Page', '/Contents': '4 0 R', '/Resources': { '/Font': { '/F1': '5 0 R' } } },
      at: 300,
    },
    '4 0': { value: { '/Length': 11 }, stream: true, at: 400 },
    '5 0': { value: { '/BaseFont': '/Helvetica' }, at: 500 },
    '10 0': { value: { '/Producer': 'u:p' }, at: 600 },
  };
  const rev2: Body = {
    ...rev1,
    '1 0': {
      value: {
        '/Type': '/Catalog',
        '/Pages': '2 0 R',
        '/Extensions': { '/ESIC': { '/ExtensionLevel': 1 } },
        '/DSS': '22 0 R',
      },
      at: 1000,
    },
    '10 0': { value: { '/Producer': 'u:p' }, at: 1100 },
    '17 0': { value: { '/Length': 5 }, stream: true, at: 1200 },
    '20 0': { value: { '/Length': 5 }, stream: true, at: 1300 },
    '21 0': { value: { '/Type': '/VRI', '/Cert': ['17 0 R'], '/CRL': ['20 0 R'] }, at: 1400 },
    '22 0': {
      value: { '/Certs': ['17 0 R'], '/CRLs': ['20 0 R'], '/VRI': { ['/' + 'A'.repeat(40)]: '21 0 R' } },
      at: 1500,
    },
  };
  edit(rev2);
  const build = (b: Body, trailer: Record<string, unknown>): { doc: QDoc; xref: Xref } => {
    const objects = new Map<string, QObj>();
    const xref = new Map<string, XrefEntry>();
    for (const [k, s] of Object.entries(b)) {
      objects.set(k, { stream: s.stream === true, value: s.value });
      xref.set(
        k,
        typeof s.at === 'string'
          ? { kind: 'compressed', container: s.at, index: 0 }
          : { kind: 'uncompressed', offset: s.at ?? 0 },
      );
    }
    return { doc: { objects, trailer: { '/Root': '1 0 R', '/Info': '10 0 R', ...trailer } }, xref };
  };
  const a = build(rev1, {});
  const b = build(rev2, trailer2);
  return { o1: a.doc, x1: a.xref, o2: b.doc, x2: b.xref };
}
const catalogOf = (r: Body): Record<string, unknown> => (r['1 0'] as Spec).value as Record<string, unknown>;

describe('[T6-M-0][F-10][gate ii/iii] revision diff', () => {
  const diff = (edit?: (r: Body) => void, trailer?: Record<string, unknown>): string =>
    reason(gateRevisionDiff(f2Facts(edit, trailer)));

  it('the F2 shape (catalog + identical /Info rewritten, /DSS closure added) is accepted', () => {
    expect(diff()).toBe('OK');
  });
  it('OBJECT_REMOVED: a freed object (F12)', () => {
    expect(diff((r) => delete r['5 0'])).toBe('OBJECT_REMOVED');
  });
  it.each([
    [
      'page content rewritten (F4/F13)',
      (r: Body) => (r['3 0'] = { value: { '/Type': '/Page', '/Annots': ['30 0 R'] }, at: 1600 }),
    ],
    ['font redefined (F5)', (r: Body) => (r['5 0'] = { value: { '/BaseFont': '/Courier' }, at: 1600 })],
    [
      'a content STREAM rewritten with an identical dict (F2-M2): invisible to a --json-stream-data=none diff',
      (r: Body) => (r['4 0'] = { value: { '/Length': 11 }, stream: true, at: 1600 }),
    ],
    [
      '/Info rewritten with different content',
      (r: Body) => (r['10 0'] = { value: { '/Producer': 'u:evil' }, at: 1600 }),
    ],
    [
      'an unrelated object rewritten byte-differently with the same content',
      (r: Body) => (r['2 0'] = { ...(r['2 0'] as Spec), at: 1600 }),
    ],
  ])('SIGNED_OBJECT_CHANGED: %s', (_n, edit) => {
    expect(diff(edit)).toBe('SIGNED_OBJECT_CHANGED');
  });
  it('MUTATION CONTROL (TC-23 (c) stream clause): an /Info that is a STREAM rewritten with an identical dict is refused; a predicate without the stream clause wrongly accepts it (Track 2)', () => {
    const withStreamInfo = (): RevisionFacts => {
      const base = f2Facts((r) => {
        r['10 0'] = { value: (r['10 0'] as Spec).value, stream: true, at: 1700 };
      });
      const o1 = new Map(base.o1.objects);
      o1.set('10 0', { ...(o1.get('10 0') as QObj), stream: true });
      return { ...base, o1: { ...base.o1, objects: o1 } };
    };
    expect(reason(gateRevisionDiff(withStreamInfo()))).toBe('SIGNED_OBJECT_CHANGED');
    const noStreamClause: RewriteAllowed = (a, b, isInfo) =>
      isInfo && JSON.stringify(a.value) === JSON.stringify(b.value);
    expect(reason(gateRevisionDiff(withStreamInfo(), noStreamClause))).toBe('OK');
    expect(
      infoRewriteAllowed(
        withStreamInfo().o1.objects.get('10 0') as never,
        withStreamInfo().o2.objects.get('10 0') as never,
        true,
      ),
    ).toBe(false);
  });
  it('control: an identical-content /Info rewrite is the ONLY non-catalog rewrite allowed (rewriting the stream is not)', () => {
    expect(diff((r) => (r['10 0'] = { value: { '/Producer': 'u:p' }, at: 1700 }))).toBe('OK');
  });
  it('DIFF_INCONSISTENT: content differs but the xref says the bytes did not move (a lying pre-filter fails closed)', () => {
    expect(diff((r) => (r['5 0'] = { value: { '/BaseFont': '/Courier' }, at: 500 }))).toBe(
      'DIFF_INCONSISTENT',
    );
  });
  it('a compressed object is as stable as its ObjStm container', () => {
    const facts = f2Facts((r) => {
      r['5 0'] = { value: { '/BaseFont': '/Helvetica' }, at: '30 0' };
    });
    expect(reason(gateRevisionDiff(facts))).toBe('SIGNED_OBJECT_CHANGED');
  });
  it('ROOT_CHANGED: another /Root', () => {
    expect(diff(undefined, { '/Root': '2 0 R' })).toBe('ROOT_CHANGED');
  });
  it('CATALOG_CHANGED: a key beyond /DSS is added (F9) / an existing key changed (ESIC) / a key dropped', () => {
    expect(diff((r) => ((catalogOf(r)['/OpenAction'] = '5 0 R'), undefined))).toBe('CATALOG_CHANGED');
    expect(diff((r) => (catalogOf(r)['/Extensions'] = { '/ESIC': { '/ExtensionLevel': 2 } }))).toBe(
      'CATALOG_CHANGED',
    );
    expect(diff((r) => delete catalogOf(r)['/Extensions'])).toBe('CATALOG_CHANGED');
  });
  it('TRAILER_NOT_ALLOWED: /Encrypt, /XRefStm', () => {
    expect(diff(undefined, { '/Encrypt': '9 0 R' })).toBe('TRAILER_NOT_ALLOWED');
    expect(diff(undefined, { '/XRefStm': 1234 })).toBe('TRAILER_NOT_ALLOWED');
  });
  it('an xref-stream revision is allowed only with the whitelisted dict keys', () => {
    const xr =
      (extra: Record<string, unknown>): ((r: Body) => void) =>
      (r) => {
        r['30 0'] = {
          value: { '/Type': '/XRef', '/Size': 31, '/W': [1, 4, 2], '/Root': '1 0 R', ...extra },
          stream: true,
          at: 1800,
        };
      };
    expect(diff(xr({}))).toBe('OK');
    expect(diff(xr({ '/OpenAction': '5 0 R' }))).toBe('TRAILER_NOT_ALLOWED');
  });
  it('DSS_REFERENCES_SIGNED_OBJECT: /Certs lists the signed page (F6 / F2-M1); the twin that adds a NEW stream passes (F2-M0)', () => {
    const certs = (extra: string, add?: (r: Body) => void) => (r: Body) => {
      (r['22 0'] as { value: Record<string, unknown> }).value['/Certs'] = ['17 0 R', extra];
      add?.(r);
    };
    expect(diff(certs('3 0 R'))).toBe('DSS_REFERENCES_SIGNED_OBJECT');
    expect(
      diff(certs('40 0 R', (r) => (r['40 0'] = { value: { '/Length': 3 }, stream: true, at: 1900 }))),
    ).toBe('OK');
  });
  it('UNREACHABLE_OR_FOREIGN_ADDITION: a new object nothing in /DSS reaches', () => {
    expect(diff((r) => (r['40 0'] = { value: { '/Length': 3 }, stream: true, at: 1900 }))).toBe(
      'UNREACHABLE_OR_FOREIGN_ADDITION',
    );
  });
  it('DSS_SHAPE: unknown /DSS key, non-stream /Certs member, bad /VRI name or entry key', () => {
    const dss = (r: Body): Record<string, unknown> => (r['22 0'] as { value: Record<string, unknown> }).value;
    expect(diff((r) => (dss(r)['/AA'] = '17 0 R'))).toBe('DSS_SHAPE');
    expect(diff((r) => (dss(r)['/Certs'] = ['21 0 R']))).toBe('DSS_SHAPE');
    expect(diff((r) => (dss(r)['/VRI'] = { '/abc': '21 0 R' }))).toBe('DSS_SHAPE');
    expect(diff((r) => ((r['21 0'] as { value: Record<string, unknown> }).value['/Evil'] = 1))).toBe(
      'DSS_SHAPE',
    );
  });
});

describe('[T6-M-0][F-10][qpdf-model] parsing', () => {
  it('parses qpdf json v2 objects, streams and the trailer; refs and canon are stable', () => {
    const doc = parseQpdfJson({
      qpdf: [
        {},
        {
          'obj:1 0 R': { value: { '/Type': '/Catalog', '/Pages': '2 0 R' } },
          'obj:4 0 R': { stream: { dict: { '/Length': 5 } } },
          trailer: { value: { '/Root': '1 0 R' } },
        },
      ],
    });
    expect(doc.objects.get('4 0')?.stream).toBe(true);
    expect(doc.trailer['/Root']).toBe('1 0 R');
  });
  it('parses --show-xref lines for both entry kinds', () => {
    const x = parseShowXref('5/0: uncompressed; offset = 416\n7/0: compressed; stream = 20, index = 3\n');
    expect(x.get('5 0')).toEqual({ kind: 'uncompressed', offset: 416 });
    expect(x.get('7 0')).toEqual({ kind: 'compressed', container: '20 0', index: 3 });
  });
});

describe('[T6-M-0][F-10][gates iv, v, vi] verdict parsers', () => {
  it('active content is REJECTED, not Track 1', () => {
    expect(gateActiveContent([])).toEqual({ ok: true });
    expect(gateActiveContent(['/JS'])).toEqual({ ok: false, outcome: 'REJECTED', reason: 'ACTIVE_CONTENT' });
  });
  it('render equality compares the two pixmap hashes', () => {
    expect(gateRender('a', 'a').ok).toBe(true);
    expect(reason(gateRender('a', 'b'))).toBe('RENDER_DIFFERS');
  });
  const valid = 'Signature #1:\n  - Total document signed\n  - Signature Validation: Signature is Valid.\n';
  const run = (o: Partial<Parameters<typeof gatePdfsig>[0]>): string =>
    reason(gatePdfsig({ stdout: valid, stderr: '', timedOut: false, exitAllowed: true, ...o }));
  it('pdfsig: one valid, totally-signed signature passes; every environment hiccup is CRYPTO_ENV_FAULT', () => {
    expect(run({})).toBe('OK');
    expect(run({ stderr: 'NSS_Init failed: security library: bad database.' })).toBe('CRYPTO_ENV_FAULT');
    expect(run({ timedOut: true })).toBe('CRYPTO_ENV_FAULT');
    expect(run({ exitAllowed: false })).toBe('CRYPTO_ENV_FAULT');
  });
  it('pdfsig: invalid, partial, extra or absent signatures are SIGNATURE_INVALID', () => {
    expect(run({ stdout: valid.replace('Signature is Valid.', 'Digest Mismatch.') })).toBe(
      'SIGNATURE_INVALID',
    );
    expect(run({ stdout: valid.replace('  - Total document signed\n', '') })).toBe('SIGNATURE_INVALID');
    expect(run({ stdout: `${valid}Signature #2:\n` })).toBe('SIGNATURE_INVALID');
    expect(run({ stdout: '' })).toBe('SIGNATURE_INVALID');
  });
});
