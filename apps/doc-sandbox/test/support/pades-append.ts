import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Deterministic synthetic controls built from the committed F2 (TC-23 F2-M0/M1/M2): each appends ONE classic-xref incremental update
 * and re-signs nothing, so the original signature still covers its prefix. Pure byte surgery: no Python, no container.
 *  - M0 (positive twin): the new revision rewrites /DSS to ALSO list a newly added dummy stream. Must stay Track 2.
 *  - M1 (DSS poisoning): the rewritten /DSS lists object `3 0 R`, the signed page. Fails only DSS_REFERENCES_SIGNED_OBJECT.
 *  - M2 (stream rewrite): page 2's content stream (obj 9) is rewritten with the SAME dict and length (invisible to a JSON diff
 *    taken with `--json-stream-data=none`) and to the page-1 render gate. Fails only SIGNED_OBJECT_CHANGED (the "any rewritten stream" clause).
 */
export const PADES_DIR = join(import.meta.dirname, '..', 'fixtures', 'pades');
export type Mutation = 'M0' | 'M1' | 'M2';

const latin1 = (s: string): Buffer => Buffer.from(s, 'latin1');

function lastStartxref(pdf: Buffer): { xref: number; size: number } {
  const tail = pdf.toString('latin1');
  const m = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (m === null) throw new Error('no startxref');
  const sizes = [...tail.matchAll(/\/Size (\d+)/g)];
  return { xref: Number(m[1]), size: Number(sizes[sizes.length - 1]?.[1]) };
}

function appendRevision(prev: Buffer, objs: ReadonlyMap<number, Buffer>, size: number): Buffer {
  const { xref } = lastStartxref(prev);
  const parts: Buffer[] = [prev];
  let at = prev.length;
  const offsets: [number, number][] = [];
  for (const [n, body] of [...objs].sort((a, b) => a[0] - b[0])) {
    const chunk = Buffer.concat([latin1(`${n} 0 obj\n`), body, latin1('\nendobj\n')]);
    offsets.push([n, at]);
    parts.push(chunk);
    at += chunk.length;
  }
  const table = offsets.map(([n, off]) => `${n} 1\n${String(off).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(
    latin1(
      `xref\n${table}trailer\n<< /Size ${size} /Root 1 0 R /Info 10 0 R /Prev ${xref} >>\nstartxref\n${at}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

const dss = (certs: string): Buffer =>
  latin1(
    `<< /Type /DSS /Certs [17 0 R 18 0 R 19 0 R${certs}] /CRLs [20 0 R] /VRI << /DDF9C118D3BA4F7621BD49263EEC64C37766622B 21 0 R >> >>`,
  );

export function mutateF2(mutation: Mutation, f2: Buffer = readFileSync(join(PADES_DIR, 'F2.pdf'))): Buffer {
  const { size } = lastStartxref(f2);
  if (mutation === 'M1') return appendRevision(f2, new Map([[22, dss(' 3 0 R')]]), size);
  if (mutation === 'M0') {
    const stream = Buffer.concat([
      latin1('<< /Length 21 >>\nstream\n'),
      latin1('SYNTHETIC-DUMMY-DATA\n'),
      latin1('endstream'),
    ]);
    return appendRevision(
      f2,
      new Map([
        [22, dss(' 40 0 R')],
        [40, stream],
      ]),
      41,
    );
  }
  const text = f2.toString('latin1');
  const m = /\n9 0 obj\n<<\s+\/Length (\d+) >>\nstream\n/.exec(text);
  if (m === null) throw new Error('F2 object 9 not found');
  const len = Number(m[1]);
  const start = m.index + m[0].length;
  const original = text.slice(start, start + len);
  const changed = original.replace('Page two', 'Page TWO');
  if (changed === original || changed.length !== len) throw new Error('M2 text edit failed');
  const stream = latin1(`<< /Length ${len} >>\nstream\n${changed}\nendstream`);
  return appendRevision(f2, new Map([[9, stream]]), size);
}
