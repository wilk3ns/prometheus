import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gateRevisionDiff, type GateResult } from '../src/pades-gates.js';
import { canon, closure, parseQpdfJson, parseShowXref, refKey, type QDoc } from '../src/qpdf-model.js';
import { mutateF2, PADES_DIR, type Mutation } from './support/pades-append.js';

/**
 * [T6-M-0][F-10][TC-23][S-T6-PADES] The PAdES gates against the REAL doc-sandbox image: its pinned qpdf / mutool / pdfsig, its baked
 * read-only NSS database, its compiled runner. Every fixture is a control (F3-F13 and the synthetic F2-M1/M2 must NOT reach Track 2;
 * F1, F2 and F2-M0 must). Needs `pnpm build` + `docker compose build doc-sandbox`; touches no running service (throwaway
 * `docker run --network none --read-only`, inputs mounted read-only).
 */
const IMAGE = process.env['PADES_PROBE_IMAGE'] ?? 'prometheus/doc-sandbox:local';
const HELPER = join(import.meta.dirname, 'support', 'pades-probe-container.mjs');
const MUTATIONS: readonly Mutation[] = ['M0', 'M1', 'M2'];
const NAMES = [...Array.from({ length: 13 }, (_, i) => `F${i + 1}`), ...MUTATIONS.map((m) => `F2-${m}`)];

let inputs = '';
beforeAll(() => {
  inputs = mkdtempSync(join(tmpdir(), 'pades-probe-'));
  for (let i = 1; i <= 13; i += 1) copyFileSync(join(PADES_DIR, `F${i}.pdf`), join(inputs, `F${i}.pdf`));
  for (const m of MUTATIONS) writeFileSync(join(inputs, `F2-${m}.pdf`), mutateF2(m));
});
afterAll(() => rmSync(inputs, { recursive: true, force: true }));

function inContainer(mode: 'classify' | 'raw' | 'facts', names: readonly string[]): unknown[] {
  const out = execFileSync(
    'docker',
    [
      ...['run', '--rm', '--network', 'none', '--read-only', '--user', '10001:10001'],
      ...['--tmpfs', '/jobs:uid=10001,gid=10001,mode=0700', '--entrypoint', 'node'],
      ...['-v', `${inputs}:/f:ro`, '-v', `${HELPER}:/probe.mjs:ro`, IMAGE, '/probe.mjs', mode, ...names],
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l) as unknown);
}

interface Row {
  n: string;
  qpdfWarnings: boolean;
  classify: GateResult<{ path: string }>;
  diffAlone?: GateResult;
  renderAlone?: GateResult;
}
const reasonOf = (r: GateResult | undefined): string => (r === undefined ? 'n/a' : r.ok ? 'OK' : r.reason);

/** TC-23 "expected first-failing gate" table; `alone` are the standalone-gate expectations it lists. */
const EXPECTED: Record<string, { first: string; outcome?: 'REJECTED'; diff?: string; render?: string }> = {
  F1: { first: 'OK' },
  F2: { first: 'OK', diff: 'OK', render: 'OK' },
  F3: { first: 'MULTIPLE_SIGNATURES' },
  F4: { first: 'SIGNED_OBJECT_CHANGED', diff: 'SIGNED_OBJECT_CHANGED', render: 'RENDER_DIFFERS' },
  F5: { first: 'SIGNED_OBJECT_CHANGED', diff: 'SIGNED_OBJECT_CHANGED' },
  F6: { first: 'ACTIVE_CONTENT', outcome: 'REJECTED', diff: 'DSS_REFERENCES_SIGNED_OBJECT' },
  F7: { first: 'MULTIPLE_SIGNATURES' },
  F8: { first: 'ACTIVE_CONTENT', outcome: 'REJECTED' },
  F9: { first: 'CATALOG_CHANGED', diff: 'CATALOG_CHANGED' },
  F10: { first: 'BYTERANGE_GAP' },
  F11: { first: 'BYTERANGE_NOT_AT_EOF' },
  F12: { first: 'OBJECT_REMOVED', diff: 'OBJECT_REMOVED' },
  F13: { first: 'SIGNED_OBJECT_CHANGED', diff: 'SIGNED_OBJECT_CHANGED', render: 'OK' },
  'F2-M0': { first: 'OK', diff: 'OK', render: 'OK' },
  'F2-M1': { first: 'DSS_REFERENCES_SIGNED_OBJECT', diff: 'DSS_REFERENCES_SIGNED_OBJECT', render: 'OK' },
  'F2-M2': { first: 'SIGNED_OBJECT_CHANGED', diff: 'SIGNED_OBJECT_CHANGED', render: 'OK' },
};

describe('[T6-M-0][F-10][S-T6-PADES] every fixture against the real image', () => {
  let rows: Row[] = [];
  beforeAll(() => {
    rows = inContainer('classify', NAMES) as Row[];
  });

  it('classifies all 16 inputs and no input makes qpdf warn', () => {
    expect(rows.map((r) => r.n)).toEqual(NAMES);
    for (const r of rows) expect(r.qpdfWarnings, r.n).toBe(false);
  });

  it.each(NAMES)('%s: first failing gate / outcome / standalone gates match TC-23', (n) => {
    const row = rows.find((r) => r.n === n) as Row;
    const want = EXPECTED[n] as NonNullable<(typeof EXPECTED)[string]>;
    expect(reasonOf(row.classify), n).toBe(want.first);
    if (!row.classify.ok) expect(row.classify.outcome, n).toBe(want.outcome ?? 'TRACK_1');
    if (want.diff !== undefined) expect(reasonOf(row.diffAlone), `${n} gate iii alone`).toBe(want.diff);
    if (want.render !== undefined) expect(reasonOf(row.renderAlone), `${n} gate v alone`).toBe(want.render);
  });

  it('0 false Track 2: exactly F1, F2 and F2-M0 are Track 2, with the right path', () => {
    const track2 = rows.filter((r) => r.classify.ok).map((r) => [r.n, (r.classify as { path: string }).path]);
    expect(track2).toEqual([
      ['F1', 'B-B'],
      ['F2', 'B-LT'],
      ['F2-M0', 'B-LT'],
    ]);
  });
});

describe('[T6-M-0][F-10][S-T6-PADES] probe record: pdfsig, NSS database, qpdf --show-xref', () => {
  interface Raw {
    n: string;
    end1: number;
    pdfsig: Record<
      'prefixNss' | 'fullNss' | 'prefixPlain' | 'fullPlain',
      { exit: number; stderr: string; lines: string[] }
    >;
    qpdfXref: { exit: number; stderr: string; head: string[]; compressed: string[] };
    qpdfJsonExit: number;
    subFilter: string | null;
  }
  let raw: Raw[] = [];
  beforeAll(() => {
    raw = inContainer('raw', ['F1', 'F2', 'F3', 'F8', 'F2-M0']) as Raw[];
    if (process.env['PADES_PROBE_DUMP'] !== undefined)
      writeFileSync(process.env['PADES_PROBE_DUMP'], JSON.stringify(raw, null, 1));
  });
  const get = (n: string): Raw => raw.find((r) => r.n === n) as Raw;

  it('with -nssdir (baked, read-only): no stderr, F1 and F2 prefix AND full verify as "Signature is Valid." (exit 0)', () => {
    for (const n of ['F1', 'F2']) {
      for (const which of ['prefixNss', 'fullNss'] as const) {
        const v = get(n).pdfsig[which];
        expect(v.exit, `${n} ${which}`).toBe(0);
        expect(v.stderr, `${n} ${which}`).toBe('');
        expect(v.lines, `${n} ${which}`).toContain('- Signature Validation: Signature is Valid.');
      }
    }
  });
  it('the prefix of F1/F2 is "Total document signed"; the full F2 is "Not total document signed" (why pdfsig runs on the prefix only)', () => {
    expect(get('F1').pdfsig.prefixNss.lines).toContain('- Total document signed');
    expect(get('F2').pdfsig.prefixNss.lines).toContain('- Total document signed');
    expect(get('F2').pdfsig.fullNss.lines).toContain('- Not total document signed');
  });
  it('CONTROL: WITHOUT -nssdir the same pdfsig prints the NSS error on stderr (the CRYPTO_ENV_FAULT trigger)', () => {
    expect(get('F1').pdfsig.prefixPlain.stderr).toMatch(/NSS_Init failed/);
  });
  it('F3 (DocTimeStamp): a second signature block is reported, so gate vi / gate i would refuse it', () => {
    expect(get('F3').pdfsig.fullNss.lines.filter((l) => l.startsWith('Signature #')).length).toBe(2);
  });
  it('qpdf --show-xref exits 0 on F1, F2, F2-M0 and parses; F8 (xref stream + ObjStm) lists compressed entries', () => {
    for (const n of ['F1', 'F2', 'F2-M0']) {
      expect(get(n).qpdfXref.exit, n).toBe(0);
      expect(get(n).qpdfJsonExit, n).toBe(0);
      expect(parseShowXref(get(n).qpdfXref.head.join('\n')).size, n).toBeGreaterThan(0);
    }
    expect(get('F8').qpdfXref.compressed.length).toBeGreaterThan(0);
    expect(parseShowXref(get('F8').qpdfXref.compressed.join('\n')).size).toBe(
      get('F8').qpdfXref.compressed.length,
    );
  });
  it('the real /SubFilter of F1 and F2 is an allowed one', () => {
    expect(get('F1').subFilter).toBe('/ETSI.CAdES.detached');
    expect(get('F2').subFilter).toBe('/ETSI.CAdES.detached');
  });
});

describe('[T6-M-0][F-10][TC-23] failing controls: the naive rule accepts what the real gate refuses', () => {
  interface Facts {
    n: string;
    o1: unknown;
    o2: unknown;
    x1: string;
    x2: string;
  }
  let facts: Facts[] = [];
  beforeAll(() => {
    facts = inContainer('facts', ['F2-M1', 'F2-M2', 'F2-M0']) as Facts[];
  });
  const load = (
    n: string,
  ): { o1: QDoc; o2: QDoc; x1: ReturnType<typeof parseShowXref>; x2: ReturnType<typeof parseShowXref> } => {
    const f = facts.find((x) => x.n === n) as Facts;
    return {
      o1: parseQpdfJson(f.o1),
      o2: parseQpdfJson(f.o2),
      x1: parseShowXref(f.x1),
      x2: parseShowXref(f.x2),
    };
  };

  /** What TC-18 4 said: "Changed by canonical JSON of the qpdf dump", blind to stream bytes. Clause (c) of TC-23 exists because of M2. */
  const jsonOnlyChanged = (o1: QDoc, o2: QDoc): string[] =>
    [...o1.objects.keys()].filter((k) => canon(o1.objects.get(k)) !== canon(o2.objects.get(k)));
  /** Without f.1: only "every added object is reachable from /DSS". */
  const addedAllReachable = (o1: QDoc, o2: QDoc): boolean => {
    const cat = o2.objects.get(refKey(o2.trailer['/Root']) as string)?.value as Record<string, unknown>;
    const d = closure(o2, [cat['/DSS']]);
    const dssKey = refKey(cat['/DSS']);
    if (dssKey !== null) d.add(dssKey);
    return [...o2.objects.keys()]
      .filter((k) => !o1.objects.has(k) && !/XRef|ObjStm/.test(canon(o2.objects.get(k)?.value)))
      .every((k) => d.has(k));
  };

  it('F2-M2: a JSON-only diff sees only {catalog, Info} (would be Track 2); the real gate refuses the rewritten stream', () => {
    const f = load('F2-M2');
    const changed = jsonOnlyChanged(f.o1, f.o2);
    expect(changed.every((k) => k === '1 0' || k === '10 0')).toBe(true);
    expect(reasonOf(gateRevisionDiff(f))).toBe('SIGNED_OBJECT_CHANGED');
  });
  it('F2-M1: "everything added is reachable from /DSS" holds (would be Track 2); the real gate refuses the signed-object reference', () => {
    const f = load('F2-M1');
    expect(addedAllReachable(f.o1, f.o2)).toBe(true);
    expect(reasonOf(gateRevisionDiff(f))).toBe('DSS_REFERENCES_SIGNED_OBJECT');
  });
  it('twin F2-M0 passes the real gate (the control fails for the stated reason only)', () => {
    expect(reasonOf(gateRevisionDiff(load('F2-M0')))).toBe('OK');
  });
});

it('the probe inputs directory is created per run and holds exactly the 16 inputs', () => {
  expect(readdirSync(inputs).length).toBe(16);
});
